"""One request over stdin/stdout. Only the host supplies credentials and targets."""
import asyncio
from base64 import b64encode
from hashlib import sha256
from html import unescape
from io import BytesIO
import json
import math
import os
import re
import stat
import sys
from urllib.parse import urlsplit

import aiohttp
from bilibili_api import Credential, aid2bvid, comment, dynamic, homepage, hot, request_settings, search, session, user, video
from bilibili_api.exceptions import ResponseCodeException
from PIL import Image

BV = re.compile(r"BV[0-9A-Za-z]{10}")
POST = re.compile(r"opus-([1-9][0-9]{0,19})")
NUMBER = re.compile(r"[1-9][0-9]{0,19}")
WEB_HEADERS = {"Referer": "https://www.bilibili.com/"}
READ_CODES = {-101: "login_required", -404: "not_found", 12006: "not_found",
              -352: "challenge", -412: "challenge", 403: "challenge", 412: "challenge",
              -509: "rate_limited", 429: "rate_limited"}
request_settings.set_wbi_retry_times(1)


class Unavailable(Exception):
    pass


def number(value):
    value = str(value)
    if not NUMBER.fullmatch(value):
        raise Unavailable("not_found")
    return value


def private_session(path, account):
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError as error:
        raise Unavailable("login_required") from error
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


async def discover(credential, account, source, keyword):
    if source == "popular":
        rows = (await hot.get_hot_videos(ps=8))["list"]
        candidates = [(row, (row.get("owner") or {}).get("name")) for row in rows]
    elif source == "recommendations":
        await check_account(credential, account)
        rows = (await homepage.get_videos(credential))["item"]
        candidates = [(row, (row.get("owner") or {}).get("name")) for row in rows if row.get("goto") == "av"]
    elif source == "following":
        await check_account(credential, account)
        rows = (await dynamic.get_dynamic_page_info(credential, dynamic.DynamicType.VIDEO))["items"] or []
        candidates = []
        for row in rows:
            modules = row.get("modules") or {}
            archive = ((modules.get("module_dynamic") or {}).get("major") or {}).get("archive")
            if row.get("type") == "DYNAMIC_TYPE_AV" and archive:
                candidates.append((archive, (modules.get("module_author") or {}).get("name")))
    elif source == "search" and isinstance(keyword, str) and 0 < len(keyword.strip()) <= 80:
        result = await search.search_by_type(keyword, search_type=search.SearchObjectType.VIDEO, page_size=12)
        candidates = [(row, row.get("author")) for row in result.get("result") or []]
    else:
        raise Unavailable("provider_unavailable")
    items = []
    seen = set()
    for row, author in candidates:
        bvid, title = row.get("bvid"), row.get("title")
        if (isinstance(bvid, str) and BV.fullmatch(bvid) and bvid not in seen
                and isinstance(title, str) and title.strip() and isinstance(author, str) and author.strip()):
            if source == "search":
                title = unescape(title.replace('<em class="keyword">', "").replace("</em>", ""))
            if title.strip():
                items.append({"id": bvid, "title": title[:200], "author": author[:100]})
                seen.add(bvid)
        if len(items) == 8:
            break
    return {"status": "ok", "source": source, "items": items}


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


async def public_asset(url, limit, *, prefix=False):
    if url.startswith("//"):
        url = "https:" + url
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or parsed.netloc != parsed.hostname or not parsed.hostname
            or not parsed.hostname.endswith((".hdslb.com", ".bilivideo.com", ".bilibili.com"))):
        return None
    headers = {**WEB_HEADERS, "Range": f"bytes=0-{limit - 1}"} if prefix else WEB_HEADERS
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as client:
        async with client.get(url, headers=headers, allow_redirects=False) as response:
            if response.status in (403, 412, 429):
                raise Unavailable(READ_CODES[response.status])
            if response.status != 200 and not (prefix and response.status == 206
                                               and response.headers.get("Content-Range", "").startswith("bytes 0-")):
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
    times = snap.get("index") or []
    # videoshot's numeric JSON index can start with a zero header followed by
    # the first frame's zero timestamp. The header is not a sprite tile.
    if len(times) >= 2 and times[0] == 0 and times[1] == 0:
        times = times[1:]
    tiles = [(index, time.get("timestamp") if isinstance(time, dict) else time)
             for index, time in enumerate(times[:10000]) if index // (cols * rows) < len(urls)]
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
    except ResponseCodeException as error:
        evidence, reason = [], READ_CODES.get(error.code, "evidence_unavailable")
    except Unavailable as error:
        evidence, reason = [], error.args[0]
    except (aiohttp.ClientError, TimeoutError, ValueError, KeyError, TypeError):
        evidence, reason = [], "evidence_unavailable"
    if reason == "not_found":
        reason = "no_subtitles"
    return {"status": "ok", "id": id_, "part": part, "title": info["title"][:200], "author": info["owner"]["name"][:100],
            "description": (info.get("desc") or "")[:3000], "evidence": evidence, "evidenceReason": reason}


def audio_prefix(data):
    import av
    import numpy as np

    rate = 16000
    samples = np.empty(45 * rate, dtype=np.float32)
    resampler = av.AudioResampler(format="s16", layout="mono", rate=rate)
    taken = 0
    try:
        with av.open(BytesIO(data), mode="r", format="mov") as container:
            for frame in container.decode(audio=0):
                for output in resampler.resample(frame):
                    count = min(len(samples) - taken, output.samples)
                    samples[taken:taken + count] = output.to_ndarray()[0, :count] / 32768.0
                    taken += count
                if taken == len(samples):
                    break
    except (av.FFmpegError, IndexError):
        # A range response can end with a partial packet. Keep only decoded samples.
        pass
    return samples[:taken]


async def transcribe(id_, part, source, info, model_path):
    page = next((row for row in info.get("pages") or [] if row["page"] == part), None)
    if source is None or page is None or not os.path.isdir(model_path):
        raise Unavailable("audio_unavailable")
    if not all(os.path.isfile(os.path.join(model_path, name)) for name in ("model.bin", "tokenizer.json")):
        raise Unavailable("audio_unavailable")
    try:
        from faster_whisper import WhisperModel
    except (ImportError, OSError) as error:
        raise Unavailable("audio_unavailable") from error
    play = await source.get_download_url(cid=page["cid"])
    dash = play.get("dash") or {}
    audio = [row for row in dash.get("audio") or []
             if row.get("mimeType") == "audio/mp4" and isinstance(row.get("baseUrl"), str)
             and type(row.get("bandwidth")) is int and row["bandwidth"] > 0]
    if not audio:
        raise Unavailable("audio_unavailable")
    asset = min(audio, key=lambda row: row["bandwidth"])
    data = await public_asset(asset["baseUrl"], 1024 * 1024, prefix=True)
    if not data:
        raise Unavailable("audio_unavailable")
    samples = audio_prefix(data)
    if not len(samples):
        raise Unavailable("audio_unavailable")
    model = WhisperModel(model_path, device="cpu", compute_type="int8", cpu_threads=2, local_files_only=True)
    segments, _ = model.transcribe(samples, beam_size=1, condition_on_previous_text=False, vad_filter=True)
    end = min(page["duration"], len(samples) / 16000)
    evidence = [{"kind": "audio", "fromSeconds": max(0, segment.start), "toSeconds": min(end, segment.end),
                 "text": segment.text.strip()[:2000]} for segment in segments
                if segment.text.strip() and 0 <= segment.start < min(end, segment.end)][:16]
    if not evidence:
        raise Unavailable("audio_unavailable")
    return {"status": "ok", "id": id_, "part": part, "evidence": evidence}


def comment_id(row):
    return number(row.get("rpid_str", row.get("rpid")))


def comment_author(row):
    return str(row.get("mid", row.get("member", {}).get("mid")))


def matches_floor(row, oid, kind, root="0"):
    return (str(row.get("oid")) == str(oid) and row.get("type") == kind
            and str(row.get("root")) == root and not row.get("invisible"))


async def comments(oid, kind, credential):
    result = await comment.get_comments_lazy(oid, comment.CommentResourceType(kind), credential=credential)
    return [row for row in result.get("replies") or [] if matches_floor(row, oid, kind)]


async def thread(oid, kind, lookup, credential, page=1):
    resource = comment.Comment(oid, comment.CommentResourceType(kind), int(lookup), credential)
    try:
        result = await resource.get_sub_comments(page_index=page, page_size=20)
    except ResponseCodeException as error:
        if error.code in (-404, 12006):
            raise Unavailable("not_found") from error
        raise
    root = result.get("root") or {}
    if not matches_floor(root, oid, kind) or str(root.get("parent")) != "0":
        raise Unavailable("not_found")
    root_id = comment_id(root)
    replies = [row for row in result.get("replies") or [] if matches_floor(row, oid, kind, root_id)]
    return root, replies, (result.get("page") or {}).get("count") or 0


async def find_floor(oid, kind, parent, credential):
    root, replies, count = await thread(oid, kind, parent, credential)
    root_id = comment_id(root)
    if root_id == parent:
        return root, root_id, root
    for page in range(1, max(1, min(3, (count + 19) // 20)) + 1):
        if page > 1:
            current_root, replies, _ = await thread(oid, kind, root_id, credential, page)
            if comment_id(current_root) != root_id:
                raise Unavailable("not_found")
        for row in replies:
            if comment_id(row) == parent:
                return row, root_id, root
    raise Unavailable("not_found")


def notice_target(item):
    parsed = urlsplit(item.get("uri") or "")
    video_hosts = ("www.bilibili.com", "m.bilibili.com", "bilibili.com")
    if parsed.scheme != "https" or parsed.netloc not in (*video_hosts, "t.bilibili.com"):
        return None
    match = re.fullmatch(r"/video/(BV[0-9A-Za-z]{10})/?", parsed.path)
    if parsed.netloc in video_hosts and match:
        return match[1]
    match = re.fullmatch(r"/(?:opus/)?([1-9][0-9]{0,19})/?", parsed.path)
    if match:
        return "opus-" + match[1]
    return None


async def matching_notices(credential, ids):
    result = await session.get_replies(credential=credential)
    for note in (result.get("items") or [])[:16]:
        item = note.get("item") or {}
        id_ = notice_target(item)
        if item.get("type") == "reply" and id_ and (ids is None or id_ in ids):
            yield note, item


async def reply_notifications(credential, account, ids):
    await check_account(credential, account)
    items = []
    resources = {}
    async for note, item in matching_notices(credential, ids):
        id_ = notice_target(item)
        try:
            if id_ not in resources:
                resources[id_] = (await target(id_, credential))[:2]
            oid, kind = resources[id_]
            if str(item.get("subject_id")) != str(oid) or item.get("business_id") != kind:
                continue
            reply, original = number(item["source_id"]), number(item["target_id"])
            sender = number((note.get("user") or {}).get("mid"))
            row, root_id, root = await find_floor(oid, kind, reply, credential)
            if (root_id != str(item.get("root_id")) or str(row.get("parent")) != original
                    or comment_author(row) != sender or sender == account):
                continue
            received_by, original_root, _ = (root, root_id, root) if root_id == original else await find_floor(
                oid, kind, original, credential)
            if original_root != root_id or comment_author(received_by) != account:
                continue
            items.append({"account": account, "eventId": number(note["id"]), "id": id_, "parent": reply,
                          "root": root_id, "authorId": sender, "author": row["member"]["uname"][:100],
                          "text": row["content"]["message"][:1000], "inReplyTo": received_by["content"]["message"][:1000]})
        except Unavailable as error:
            if error.args[0] != "not_found":
                raise
        if len(items) >= 8:
            break
    return {"status": "ok", "items": items}


async def execute(request):
    operation = request["operation"]
    if operation == "resolveAid":
        aid = number(request["aid"])
        if int(aid) >= 2**51:
            raise Unavailable("not_found")
        return {"status": "ok", "aid": aid, "id": aid2bvid(int(aid))}
    account = number(request["account"])
    credential, generation = private_session(request["sessionPath"], account)
    if operation == "account":
        await check_account(credential, account)
        return {"status": "ready", "account": account}
    if operation == "discover":
        return await discover(credential, account, request.get("source", "popular"), request.get("keyword"))
    if operation == "notifications":
        return await reply_notifications(credential, account, request.get("ids"))
    id_ = request["id"]
    parent = number(request["parent"]) if request.get("parent") is not None else None
    if operation == "send":
        plan = request["plan"]
        if generation != plan["generation"]:
            raise Unavailable("login_required")
        root = int(plan["root"]) if plan["root"] else None
        try:
            response = await comment.send_comment(request["text"], plan["oid"], comment.CommentResourceType(plan["kind"]),
                root=root, parent=int(parent) if parent else None, credential=credential)
        except ResponseCodeException as error:
            reason = {**READ_CODES, -102: "login_required", -111: "login_required", 12002: "comments_closed"}.get(error.code)
            if reason:
                return {"status": "failed", "account": account, "id": id_, "parent": parent, "reason": reason}
            raise
        return {"status": "accepted", "account": account, "id": id_, "parent": parent,
                "text": request["text"], "commentId": comment_id(response)}
    oid, kind, source, info = await target(id_, credential)
    if operation == "read":
        return await read(id_, request["part"], source, info)
    if operation == "frames":
        return await storyboard(id_, request["part"], source, info)
    if operation == "audio":
        return await transcribe(id_, request["part"], source, info, request["speechModelPath"])
    if operation == "discussion":
        rows = [(await find_floor(oid, kind, parent, credential))[0]] if parent else await comments(oid, kind, credential)
        return {"status": "ok", "id": id_, "items": [
            {"id": comment_id(row), "author": row["member"]["uname"][:100], "text": row["content"]["message"][:1000]}
            for row in rows if row.get("member", {}).get("uname")
            and row.get("content", {}).get("message", "").strip()][:30]}
    if operation == "prepare":
        if request["action"] != ("reply" if parent else "comment") or not 0 < len(request["text"].strip()) <= 500:
            raise Unavailable("not_found")
        await check_account(credential, account)
        root = (await find_floor(oid, kind, parent, credential))[1] if parent else None
        return {"status": "ok", "oid": oid, "kind": kind, "root": root, "generation": generation}
    if operation == "readComment":
        comment_id_ = number(request["commentId"])
        # Public readback distinguishes platform acceptance from public visibility.
        row, root_id, _ = await find_floor(oid, kind, comment_id_, Credential())
        if comment_author(row) == account and str(row["parent"]) == (parent or "0"):
            return {"status": "visible", "account": account, "id": id_, "parent": parent,
                    "commentId": comment_id_, "root": root_id, "authorId": comment_author(row),
                    "text": row["content"]["message"]}
        raise Unavailable("not_found")
    raise Unavailable("provider_unavailable")


def main():
    try:
        result = asyncio.run(asyncio.wait_for(execute(json.load(sys.stdin)), 24))
    except Unavailable as error:
        result = {"status": "unavailable", "reason": error.args[0]}
    except ResponseCodeException as error:
        result = {"status": "unavailable", "reason": READ_CODES.get(error.code, "provider_unavailable")}
    except Exception:
        result = {"status": "unavailable", "reason": "provider_unavailable"}
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    main()
