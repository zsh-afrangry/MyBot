"""One request over stdin/stdout. Only the host supplies credentials and targets."""
import asyncio
from base64 import b64encode
from hashlib import sha256
from io import BytesIO
import json
import math
import os
import re
import stat
import sys
from urllib.parse import urlsplit

import aiohttp
from bilibili_api import Credential, comment, dynamic, hot, request_settings, session, user, video
from bilibili_api.exceptions import ResponseCodeException
from PIL import Image

BV = re.compile(r"BV[0-9A-Za-z]{10}")
POST = re.compile(r"opus-([1-9][0-9]{0,19})")
NUMBER = re.compile(r"[1-9][0-9]{0,19}")
WEB_HEADERS = {"Referer": "https://www.bilibili.com/"}
request_settings.set_wbi_retry_times(1)


class Unavailable(Exception):
    pass


def number(value):
    value = str(value)
    if not NUMBER.fullmatch(value):
        raise Unavailable("not_found")
    return value


def private_session(path, account):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise Unavailable("provider_unavailable")
        data = file.read(16 * 1024 + 1)
    if len(data) > 16 * 1024:
        raise Unavailable("provider_unavailable")
    values = json.loads(data)
    if str(values.get("dedeuserid")) != account or not values.get("sessdata"):
        raise Unavailable("login_required")
    fields = ("sessdata", "bili_jct", "buvid3", "buvid4", "dedeuserid")
    return Credential(**{key: str(values[key]) for key in fields if values.get(key)}), sha256(data).hexdigest()


async def check_account(credential, account):
    if str((await user.get_self_info(credential))["mid"]) != account:
        raise Unavailable("login_required")


async def target(id_, credential):
    if BV.fullmatch(id_):
        source = video.Video(bvid=id_, credential=credential)
        info = await source.get_info()
        if info["bvid"] != id_:
            raise Unavailable("not_found")
        return int(info["aid"]), 1, source, info
    post = POST.fullmatch(id_)
    if not post:
        raise Unavailable("not_found")
    info = (await dynamic.Dynamic(int(post[1]), credential=credential).get_info())["item"]
    basic = info["basic"]
    if info["id_str"] != post[1] or int(basic["comment_type"]) not in (11, 17):
        raise Unavailable("not_found")
    return int(number(basic["rid_str"])), int(basic["comment_type"]), None, info


async def public_asset(url, limit):
    if url.startswith("//"):
        url = "https:" + url
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or parsed.netloc != parsed.hostname or not parsed.hostname
            or not parsed.hostname.endswith((".hdslb.com", ".bilivideo.com", ".bilibili.com"))):
        return None
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as client:
        async with client.get(url, headers=WEB_HEADERS, allow_redirects=False) as response:
            if response.status != 200:
                return None
            data = bytearray()
            async for chunk in response.content.iter_chunked(8192):
                data.extend(chunk)
                if len(data) > limit:
                    return None
    return data


async def subtitles(source, cid):
    info = await source.get_subtitle(cid=cid)
    tracks = info.get("subtitles")
    if not tracks:
        if info.get("need_login_subtitle"):
            return [], "login_required"
        return [], "no_subtitles" if tracks == [] else "evidence_unavailable"
    track = next((row for row in tracks if row.get("lan") in ("zh-CN", "zh", "ai-zh")), tracks[0])
    data = await public_asset(track["subtitle_url"], 1024 * 1024)
    if not data:
        return [], "evidence_unavailable"
    rows = [row for row in json.loads(data)["body"]
            if isinstance(row.get("content"), str) and row["content"].strip()
            and all(type(row.get(key)) in (int, float) and math.isfinite(row[key]) for key in ("from", "to"))
            and 0 <= row["from"] <= row["to"]]
    rows.sort(key=lambda row: row["from"])
    count = min(16, len(rows))
    indices = [round(index * (len(rows) - 1) / max(1, count - 1)) for index in range(count)]
    return [{"kind": "subtitle", "fromSeconds": rows[index]["from"], "toSeconds": rows[index]["to"],
             "text": rows[index]["content"][:2000]} for index in indices], "evidence_unavailable"


async def storyboard(id_, part, source, info):
    # A Bilibili storyboard on a multi-part item only establishes P1 coverage.
    if source is None or part != 1:
        raise Unavailable("no_storyboard")
    page = next((item for item in info["pages"] if item["page"] == part), None)
    if not page or page["duration"] <= 0:
        raise Unavailable("no_storyboard")
    duration = page["duration"]
    snap = await source.get_video_snapshot(cid=page["cid"], json_index=True, pvideo=False)
    cols, rows = snap.get("img_x_len", 0), snap.get("img_y_len", 0)
    width, height = snap.get("img_x_size", 0), snap.get("img_y_size", 0)
    if not (0 < cols <= 20 and 0 < rows <= 20 and 0 < width <= 640 and 0 < height <= 480):
        raise Unavailable("no_storyboard")
    urls = snap.get("image") or []
    tiles = [(index, time.get("timestamp") if isinstance(time, dict) else time)
             for index, time in enumerate((snap.get("index") or [])[:10000]) if index // (cols * rows) < len(urls)]
    tiles = [(index, time) for index, time in tiles if type(time) in (int, float) and math.isfinite(time) and time >= 0]
    if not tiles:
        raise Unavailable("no_storyboard")
    scale = 1000 if max(time for _, time in tiles) > 1.5 * duration else 1
    candidates = [(index, time / scale) for index, time in tiles if time <= duration * scale]
    if not candidates:
        raise Unavailable("no_storyboard")
    index, timestamp = min(candidates, key=lambda entry: abs(entry[1] - duration / 2))
    sheet, tile = divmod(index, cols * rows)
    sprite = await public_asset(urls[sheet], 6 * 1024 * 1024)
    if not sprite:
        raise Unavailable("no_storyboard")
    x, y = (tile % cols) * width, (tile // cols) * height
    with Image.open(BytesIO(sprite), formats=("JPEG", "PNG", "WEBP")) as image:
        if image.width * image.height > 25000000 or x + width > image.width or y + height > image.height:
            raise Unavailable("no_storyboard")
        output = BytesIO()
        image.crop((x, y, x + width, y + height)).convert("RGB").save(output, format="JPEG", quality=75)
    data = b64encode(output.getvalue()).decode("ascii")
    if len(data) > 160000:
        raise Unavailable("no_storyboard")
    return {"status": "ok", "id": id_, "part": part, "atSeconds": timestamp, "data": data}


async def read(id_, part, source, info):
    if source is None:
        modules = info["modules"]
        body = modules["module_dynamic"]
        summary = (body.get("desc") or (body.get("major") or {}).get("opus", {}).get("summary") or {}).get("text", "")
        return {"status": "ok", "id": id_, "part": 1, "title": "B 站动态",
                "author": modules["module_author"]["name"][:100], "description": summary[:3000],
                "evidence": [], "evidenceReason": "evidence_unavailable"}
    page = next((row for row in info["pages"] if row["page"] == part), None)
    if page is None:
        raise Unavailable("not_found")
    try:
        evidence, reason = await subtitles(source, page["cid"])
    except (aiohttp.ClientError, TimeoutError, ResponseCodeException, ValueError, KeyError, TypeError):
        evidence, reason = [], "evidence_unavailable"
    return {"status": "ok", "id": id_, "part": part, "title": info["title"][:200], "author": info["owner"]["name"][:100],
            "description": (info.get("desc") or "")[:3000], "evidence": evidence, "evidenceReason": reason}


def comment_id(row):
    return number(row.get("rpid_str", row.get("rpid")))


def comment_author(row):
    return str(row.get("mid", row.get("member", {}).get("mid")))


async def comments(oid, kind, credential, root=None):
    type_ = comment.CommentResourceType(kind)
    if root is not None:
        result = await comment.Comment(oid, type_, int(root), credential).get_sub_comments(page_size=20)
    else:
        result = await comment.get_comments_lazy(oid, type_, credential=credential)
    return [row for row in (result.get("replies") or []) if row.get("oid") == oid and row.get("type") == kind
            and str(row.get("root")) == (root or "0")]


def notice_target(item):
    parsed = urlsplit(item.get("uri") or "")
    if parsed.scheme != "https" or parsed.netloc not in ("www.bilibili.com", "t.bilibili.com"):
        return None
    match = re.fullmatch(r"/video/(BV[0-9A-Za-z]{10})/?", parsed.path)
    if parsed.netloc == "www.bilibili.com" and match:
        return match[1]
    match = re.fullmatch(r"/(?:opus/)?([1-9][0-9]{0,19})/?", parsed.path)
    if match:
        return "opus-" + match[1]
    return None


async def matching_notices(credential, ids):
    result = await session.get_replies(credential=credential)
    for note in result.get("items") or []:
        item = note.get("item") or {}
        if item.get("type") == "reply" and notice_target(item) in ids:
            yield note, item


async def find_parent(oid, kind, id_, parent, credential):
    if any(comment_id(row) == parent for row in await comments(oid, kind, credential)):
        return parent
    async for _, item in matching_notices(credential, [id_]):
        if (str(item.get("source_id")) == parent and item.get("subject_id") == oid and item.get("business_id") == kind):
            root = number(item["root_id"])
            if any(comment_id(row) == parent for row in await comments(oid, kind, credential, root)):
                return root
    raise Unavailable("not_found")


async def reply_notifications(credential, account, ids):
    await check_account(credential, account)
    items = []
    resources = {}
    async for note, item in matching_notices(credential, ids):
        id_ = notice_target(item)
        if id_ not in resources:
            resources[id_] = (await target(id_, credential))[:2]
        oid, kind = resources[id_]
        if item.get("subject_id") != oid or item.get("business_id") != kind:
            continue
        root, reply = number(item["root_id"]), number(item["source_id"])
        sender = str((note.get("user") or {}).get("mid"))
        for row in await comments(oid, kind, credential, root):
            if comment_id(row) == reply and comment_author(row) == sender and sender != account:
                items.append({"account": account, "eventId": number(note["id"]), "id": id_, "parent": reply,
                              "text": row["content"]["message"][:1000]})
                break
        if len(items) >= 8:
            break
    return {"status": "ok", "items": items}


async def execute(request):
    operation, account = request["operation"], number(request["account"])
    credential, generation = private_session(request["sessionPath"], account)
    if operation == "account":
        await check_account(credential, account)
        return {"status": "ready", "account": account}
    if operation == "discover":
        result = await hot.get_hot_videos(ps=8)
        items = [{"id": row["bvid"], "title": row["title"][:200], "author": row["owner"]["name"][:100]}
                 for row in result["list"] if BV.fullmatch(row.get("bvid", "")) and row.get("title")
                 and (row.get("owner") or {}).get("name")]
        return {"status": "ok", "source": "popular", "items": items}
    if operation == "notifications":
        return await reply_notifications(credential, account, request["ids"])
    id_ = request["id"]
    parent = number(request["parent"]) if request.get("parent") is not None else None
    if operation == "send":
        plan = request["plan"]
        if generation != plan["generation"]:
            raise Unavailable("login_required")
        root = int(plan["root"]) if plan["root"] else None
        response = await comment.send_comment(request["text"], plan["oid"], comment.CommentResourceType(plan["kind"]),
            root=root, parent=int(parent) if parent else None, credential=credential)
        return {"status": "accepted", "account": account, "id": id_, "parent": parent,
                "text": request["text"], "commentId": comment_id(response)}
    oid, kind, source, info = await target(id_, credential)
    if operation == "read":
        return await read(id_, request["part"], source, info)
    if operation == "frames":
        return await storyboard(id_, request["part"], source, info)
    root = await find_parent(oid, kind, id_, parent, credential) if parent else None
    if operation == "discussion":
        rows = await comments(oid, kind, credential, root if root != parent else None)
        return {"status": "ok", "id": id_, "items": [
            {"id": comment_id(row), "author": row["member"]["uname"][:100], "text": row["content"]["message"][:1000]}
            for row in rows if (parent is None or comment_id(row) == parent) and row.get("member", {}).get("uname")
            and row.get("content", {}).get("message", "").strip()][:30]}
    if operation == "prepare":
        if request["action"] != ("reply" if parent else "comment") or not 0 < len(request["text"].strip()) <= 500:
            raise Unavailable("not_found")
        await check_account(credential, account)
        return {"status": "ok", "oid": oid, "kind": kind, "root": root, "generation": generation}
    if operation == "readComment":
        for row in await comments(oid, kind, credential, root):
            if comment_id(row) == request["commentId"] and comment_author(row) == account and str(row["parent"]) == (parent or "0"):
                return {"status": "visible", "account": account, "id": id_, "parent": parent,
                        "commentId": request["commentId"], "text": row["content"]["message"]}
        raise Unavailable("not_found")
    raise Unavailable("provider_unavailable")


def main():
    try:
        result = asyncio.run(asyncio.wait_for(execute(json.load(sys.stdin)), 24))
    except Unavailable as error:
        result = {"status": "unavailable", "reason": error.args[0]}
    except ResponseCodeException as error:
        reason = {-101: "login_required", -404: "not_found", -352: "challenge", -412: "challenge",
                  403: "challenge", 412: "challenge", 429: "rate_limited"}.get(error.code, "provider_unavailable")
        result = {"status": "unavailable", "reason": reason}
    except Exception:
        result = {"status": "unavailable", "reason": "provider_unavailable"}
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    main()
