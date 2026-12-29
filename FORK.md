# gdinizds/cobalt

Fork of [imputnet/cobalt](https://github.com/imputnet/cobalt) (AGPL-3.0) used by a
self-hosted Discord downloader bot. Branch `custom` is based on cobalt 11.7.1
(`a636575`) with these changes:

- **TikTok cookies**: `tiktok` is an allowed service in `cookies.json`. When set,
  the session cookie is sent with the post page and media requests, so posts that
  need a logged-in account (e.g. age-restricted) can be downloaded.
  TikTok's WAF answers logged-in requests that carry an outdated browser user agent
  with a "Please wait..." challenge, so set `TIKTOK_USER_AGENT` to a current browser
  (ideally the one the cookies came from). If the logged-in request is still
  challenged or the session expired, the post is fetched again anonymously.
- **Stream fallback**: when the chunked `HEAD` probe fails or has no
  `content-length`, the size is read from a 1-byte range request; if that fails too, the stream
  retries as a plain `GET` instead of failing.
- **YouTube client**: videos are requested as `VISIONOS` first and `IOS` second,
  because YouTube blocks `IOS` media past ~32 MB on some videos. HLS and subtitles
  still use `IOS`.
- **Interrupted streams**: when YouTube or VK media fails midway, the tunnel answers
  502 (or drops the connection) instead of ending a truncated file as a success.
- **YouTube session server**: `POST` with an empty JSON body.
- **Instagram**: sends `x-ig-app-id`, so logged-in requests are not challenged.
- **Post text**: successful responses include `text: { title, description, author }`
  with the post caption / tweet text / video description, for Instagram, TikTok,
  Twitter and YouTube. Fields are omitted when empty, and `text` is omitted when
  there is nothing to return.

## cookies.json

```json
{
    "tiktok": ["sessionid=...; sid_tt=...; tt_chain_token=...; ttwid=...; msToken=..."]
}
```

Use a secondary account. Never commit real cookies.

## Image

Push a `v<version>` tag (e.g. `v11.7.1-gdinizds.1`) and
`.github/workflows/publish.yml` publishes `ghcr.io/gdinizds/cobalt:<version>`.
