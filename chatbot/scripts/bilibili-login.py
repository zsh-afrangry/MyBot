"""Display a Bilibili QR code and create a host-owned session file after confirmation.

This contacts Bilibili Passport, creates a real session for the scanned account,
and writes the specified new local file. It does not use passwords or publish.
"""
import argparse
import asyncio
import json
import os
from pathlib import Path
import stat
from urllib.parse import parse_qs, urlsplit

import aiohttp
from bilibili_api import Credential, user
import qrcode

BASE = "https://passport.bilibili.com/x/passport-login/web/qrcode/"
REFERER = "https://www.bilibili.com/"
LOGIN_HOSTS = {"account.bilibili.com", "passport.bilibili.com", "bilibili.com", "www.bilibili.com"}


async def login():
    async with aiohttp.ClientSession(headers={"Referer": REFERER, "Origin": "https://www.bilibili.com"},
                                     timeout=aiohttp.ClientTimeout(total=10)) as client:
        async def read(action, **params):
            async with client.get(BASE + action, params={"source": "main-fe-header", **params},
                                  allow_redirects=False) as response:
                response.raise_for_status()
                result = await response.json()
                if result.get("code") != 0:
                    raise RuntimeError("Bilibili Passport rejected the request")
                cookies = {name.lower(): item.value for name, item in response.cookies.items()}
                return result["data"], cookies

        issued, _ = await read("generate")
        page = urlsplit(issued["url"])
        if page.scheme != "https" or page.netloc not in LOGIN_HOSTS:
            raise RuntimeError("Unexpected QR login destination")
        qr = qrcode.QRCode()
        qr.add_data(issued["url"])
        print("请用专用 B 站账号扫码并确认登录。", flush=True)
        qr.print_ascii(invert=True)
        deadline = asyncio.get_running_loop().time() + 175
        while asyncio.get_running_loop().time() < deadline:
            await asyncio.sleep(5)
            result, cookies = await read("poll", qrcode_key=issued["qrcode_key"])
            if result.get("code") in (86101, 86090):
                continue
            if result.get("code") != 0:
                raise RuntimeError("Bilibili did not confirm QR login")
            page = urlsplit(result.get("url", ""))
            fields = {}
            if page.scheme == "https" and page.netloc in LOGIN_HOSTS:
                fields = {key.lower(): values[0] for key, values in parse_qs(page.query).items()
                          if len(values) == 1}
            names = ("sessdata", "bili_jct", "buvid3", "buvid4", "dedeuserid")
            values = {key: cookies.get(key) or fields.get(key) for key in names}
            credential = Credential(**{key: value for key, value in values.items() if value})
            if not (values["sessdata"] and values["dedeuserid"]):
                raise RuntimeError("Bilibili returned no authenticated session")
            profile = await user.get_self_info(credential)
            if str(profile.get("mid")) != values["dedeuserid"]:
                raise RuntimeError("Bilibili account verification failed")
            return values
    raise RuntimeError("QR login expired")


def main():
    parser = argparse.ArgumentParser(description="Prepare an isolated Bilibili QR session.")
    parser.add_argument("--session", type=Path, required=True, help="New credential file inside a private directory")
    args = parser.parse_args()
    info = args.session.parent.stat()
    if not args.session.is_absolute() or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        parser.error("Use an absolute path inside a directory owned by this user with mode 0700")
    if os.path.lexists(args.session):
        parser.error("Choose a new session file")
    try:
        values = asyncio.run(asyncio.wait_for(login(), 200))
        descriptor = os.open(args.session, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(descriptor, "w") as file:
            json.dump(values, file)
        print("B 站账号已核对，UID " + values["dedeuserid"])
    except Exception as error:
        parser.exit(1, "B 站扫码未完成（" + type(error).__name__ + "）\n")


if __name__ == "__main__":
    main()
