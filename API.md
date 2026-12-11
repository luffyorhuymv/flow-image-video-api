# gFlow Studio API

REST API của gFlow Studio — dashboard local điều khiển `gflow-cli` (Google Flow / Veo / Imagen).
Mọi response đều là JSON. Lỗi trả về dạng:

```json
{ "error": { "message": "...", "details": [] } }
```

## 1. Kết nối & xác thực

| Chế độ | Base URL |
|---|---|
| Local | `http://127.0.0.1:8789` |
| Tailscale (tailnet-only, HTTPS) | `https://admin-2.greyhound-denebola.ts.net` |

Server chạy ở chế độ token auth. Token nằm ở:

```
%LOCALAPPDATA%\gflow-studio-ui\ui-token.txt
```

Mọi request `/api/*` cần header:

```
Authorization: Bearer <token>
```

Setup cho shell:

```bash
BASE=http://127.0.0.1:8789          # hoặc https://admin-2.greyhound-denebola.ts.net
TOKEN=$(cat "$LOCALAPPDATA/gflow-studio-ui/ui-token.txt" | tr -d '\r\n ')
AUTH="Authorization: Bearer $TOKEN"
```

## 2. Quy ước chung

- Body là JSON camelCase (`workspaceId`, `imagePrompt`, ...), không phải snake_case.
- Asset actions tốn Flow/Veo credits (`upscale-video`, `edit-video`, `extend-video`) bắt buộc `acknowledgeCredits: true` trong body, nếu không server trả 400. Còn generation/storyboard runs thì không cần — chi phí là mặc định của việc tạo run.
- Image generation dùng image quota, không tốn Veo credits.
- Tối đa 20 prompts/scenes mỗi run.
- Upload: png/jpg/jpeg/webp, tối đa 15MB/file, 20 file/request.

## 3. Endpoints

### 3.1. Health / models / profiles

```bash
# Health — không cần body
curl -s -H "$AUTH" $BASE/api/health

# Danh sách models theo loại
curl -s -H "$AUTH" $BASE/api/models

# Danh sách profiles gflow đã login
curl -s -H "$AUTH" $BASE/api/profiles

# Login profile mới (trả về URL để user mở browser)
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"profile":"ten-profile"}' \
  $BASE/api/profiles/login

# Login từ xa qua web UI (chỉ server Linux có xvfb+x11vnc) — mở phiên noVNC,
# user hoàn tất sign-in ngay trong trình duyệt của mình.
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"profile":"ten-profile"}' \
  $BASE/api/profiles/login-remote
curl -s -H "$AUTH" $BASE/api/profiles/login-remote/status
curl -s -X DELETE -H "$AUTH" $BASE/api/profiles/login-remote   # huỷ phiên

# Đồng bộ session Google đã có sang server này (import cookie đã giải mã qua CDP).
# Thường chạy từ scripts/sync-cookies.mjs trên máy nguồn, không tự curl.
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"cookies":[{"name":"SID","value":"...","domain":".google.com"}]}' \
  $BASE/api/profiles/ten-profile/import-cookies
```

### 3.1b. API keys (chỉ master token)

Key dạng `gfsk_...`, hiện plaintext đúng một lần lúc tạo. Key có đủ quyền như
master token trừ việc quản lý key — các endpoint dưới đây bắt buộc master token.

```bash
# Tạo key — response chứa plaintext key duy nhất một lần
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"name":"may-ca-nhan"}' $BASE/api/keys

# Liệt kê (không bao giờ lộ hash/key)
curl -s -H "$AUTH" $BASE/api/keys

# Thu hồi (soft revoke, hiệu lực ngay)
curl -s -X DELETE -H "$AUTH" $BASE/api/keys/<keyId>
```

Máy khác trong tailnet dùng key y hệt token: `-H "Authorization: Bearer gfsk_..."` hoặc `-H "x-api-key: gfsk_..."`.

### 3.1c. Rate limit & account rotation

Server tự động xoay tài khoản Google và giới hạn tốc độ để tránh `PUBLIC_ERROR_UNUSUAL_ACTIVITY_TOO_MUCH_TRAFFIC` (rate limit phía Google, quan sát thực tế: ~35 ảnh/giờ/account bị chặn).

**Quy tắc:**

- Mỗi job generation mới (`image-t2i`, `image-i2i` không kèm media Flow, `video-t2v`...) được gán account **lúc thực thi**, không phải lúc tạo. `settings.profile` trong request chỉ còn là gợi ý (và hoàn toàn có thể bỏ trống).
- Account được chọn: ít job nhất trong giờ qua, không bị khóa, chưa chạm cap.
- Cap mặc định: **20 job/giờ/account** và **40 job/giờ toàn server** (tính cả job fail — request fail vẫn đã tới backend Google). Chỉnh bằng env `GFLOW_HOURLY_CAP_PER_ACCOUNT` / `GFLOW_HOURLY_CAP_TOTAL`.
- Cap ngày: **100 job/ngày/account** và **180 job/ngày toàn server** (cửa sổ trượt 24h) — cap giờ cho phép 480 job/ngày/account, mức không con người nào dùng. Chỉnh bằng `GFLOW_DAILY_CAP_PER_ACCOUNT` / `GFLOW_DAILY_CAP_TOTAL`.
- **Pacing giả lập con người**: giữa 2 submission liên tiếp trên cùng account tối thiểu 150–300s (150s + jitter ngẫu nhiên tới 150s), và giữa 2 submission bất kỳ toàn server tối thiểu 30–90s. Cap giờ cho phép burst 20 job trong 1 phút — đó là tín hiệu bot mạnh nhất; pacing là lớp chặn burst đó. Env: `GFLOW_PACE_ACCOUNT_MS`, `GFLOW_PACE_ACCOUNT_JITTER_MS`, `GFLOW_PACE_GLOBAL_MS`, `GFLOW_PACE_GLOBAL_JITTER_MS`. Pacing persist qua restart và được tính kể cả job fail.
- Job thao tác trên media đã có trong Flow (upscale/edit/extend, i2v với frame là media_id) **không xoay được** — buộc chạy đúng account sở hữu media, nhưng vẫn tuân cap.
- Job local (`video-assemble`, `video-captions`) không chiếm quota.
- Khi job fail với `UNUSUAL_ACTIVITY`: account đó bị **khóa leo thang 6h → 12h → 24h** theo số lần bị block liên tiếp (`GFLOW_BLOCK_COOLDOWN_MS` là nền). Một job thành công reset thang leo về 0 — bằng chứng account khỏe lại. Các job tiếp theo tự chuyển sang account khỏe; nếu không còn account nào, job **nằm chờ trong queue** (retry mỗi 60s, chỉnh `GFLOW_REQUEUE_DELAY_MS`) thay vì hammer Google — kinh nghiệm cho thấy hammer làm block kéo dài.
- Job đang chờ trong queue kèm trường `waitReason` trong API (`GET /api/jobs`, `GET /api/runs/:id`): giải thích đang chờ vì pacing, cap, hay tất cả account bị khóa — kèm ước lượng thời gian chờ.
- Xoay acc không phải bất tử: các account cùng máy/IP/fingerprint vẫn có thể bị Google liên kết. Cap tồn tại là vì lý do đó.

**`GET /api/profiles`** — response giờ kèm trạng thái rotation:

```json
{
  "profiles": [
    {
      "name": "acc_a", "cookies_present": true, "google_account": "...",
      "rotation": { "blocked_until": null, "block_reason": "", "block_count": 0, "recent_hourly_jobs": 3, "hourly_cap": 20, "recent_daily_jobs": 10, "daily_cap": 100, "pace_wait_ms": 0 }
    }
  ],
  "rotation": { "per_account_hourly_cap": 20, "total_hourly_cap": 40, "total_recent_hourly_jobs": 3, "per_account_daily_cap": 100, "total_daily_cap": 180, "total_recent_daily_jobs": 25 }
}
```

**`POST /api/profiles/:name/unblock`** — mở khóa tay một account (vd: khi bạn biết chắc Google đã thả). Queue được xử lý ngay sau khi mở.

### 3.2. Workspaces

```bash
# Liệt kê
curl -s -H "$AUTH" $BASE/api/workspaces

# Tạo
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"name":"du-an-a","description":"Video quang cao","defaultSettings":{"model":"nano2"}}' \
  $BASE/api/workspaces

# Chi tiết / sửa / xoá (xoá = archive)
curl -s -H "$AUTH" $BASE/api/workspaces/<workspaceId>
curl -s -X PATCH -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"name":"ten-moi"}' $BASE/api/workspaces/<workspaceId>
curl -s -X DELETE -H "$AUTH" $BASE/api/workspaces/<workspaceId>
```

### 3.3. Prompt templates

```bash
curl -s -H "$AUTH" $BASE/api/workspaces/<workspaceId>/templates

curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"name":"cinematic","body":"cinematic lighting, 35mm film, ..."}' \
  $BASE/api/workspaces/<workspaceId>/templates

curl -s -X PATCH -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"body":"noi dung moi"}' $BASE/api/templates/<templateId>
curl -s -X DELETE -H "$AUTH" $BASE/api/templates/<templateId>
```

### 3.4. Assets

```bash
# Liệt kê (lọc theo kind=image|video nếu cần)
curl -s -H "$AUTH" "$BASE/api/workspaces/<workspaceId>/assets"
curl -s -H "$AUTH" "$BASE/api/workspaces/<workspaceId>/assets?kind=video"

# Upload reference (multipart, field name = files)
curl -s -X POST -H "$AUTH" -F "files=@D:\path\anh1.png" -F "files=@D:\path\anh2.png" \
  $BASE/api/workspaces/<workspaceId>/assets

# Tải file media của asset về
curl -s -H "$AUTH" $BASE/api/assets/<assetId>/file -o output.mp4

# Xoá asset
curl -s -X DELETE -H "$AUTH" $BASE/api/assets/<assetId>
```

### 3.5. Storyboard parse

```bash
# mode=structured (parser built-in, không cần LLM)
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"script":"Scene 1: Mo man\nMot con meo buoc vao thanh pho neon\n\nScene 2: Hanh dong\nMeo chay qua cac con hem","mode":"structured"}' \
  $BASE/api/storyboard/parse

# mode=ai — cần GFLOW_CLI_LLM_API_KEY/GFLOW_CLI_LLM_BASE_URL trên server, 503 nếu chưa config
```

### 3.6. Runs

**Generation run** — `kind` mặc định là `generation`. `input.mode` là một trong:
`image-t2i`, `image-i2i`, `video-t2v`, `video-i2v`, `video-r2v`.

```bash
# Text-to-image (image quota)
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{
    "workspaceId": "<workspaceId>",
    "kind": "generation",
    "settings": { "profile": "luffyorhuy-02" },
    "input": {
      "mode": "image-t2i",
      "prompts": ["a cat walking through neon city, cinematic"],
      "model": "nano2"
    }
  }' \
  $BASE/api/runs

# Text-to-video (TỐN VEO CREDITS — cần acknowledgeCredits)
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{
    "workspaceId": "<workspaceId>",
    "kind": "generation",
    "settings": { "profile": "luffyorhuy-02" },
    "input": {
      "mode": "video-t2v",
      "prompts": ["slow dolly through neon alley, rain"],
      "model": "veo-3.1-fast",
      "duration": 8
    }
  }' \
  $BASE/api/runs

# Image-to-video: input.referenceIds = [assetId] upload sẵn
# Batch: "prompts" nhận tối đa 20 phần tử — mỗi prompt 1 job riêng
```

**Storyboard run** — lấy `scenes` từ `/api/storyboard/parse` hoặc tự build:

```bash
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{
    "workspaceId": "<workspaceId>",
    "kind": "storyboard",
    "settings": { "profile": "luffyorhuy-02" },
    "input": {
      "scenes": [
        {
          "title": "Mo man",
          "script_text": "Meo buoc vao thanh pho",
          "image_prompt": "a cat walking into neon city, cinematic",
          "video_prompt": "camera follows the cat slowly",
          "duration": 8,
          "enabled": true
        }
      ],
      "storyboardMode": "review",
      "imageModel": "nano2",
      "videoModel": "veo-3.1-fast"
    },
    "submit": true
  }' \
  $BASE/api/runs
```

- `storyboardMode: "review"` — tạo ảnh xong dừng ở `awaiting_review` để chọn ảnh rồi mới làm video.
- `storyboardMode: "auto"` — tự chọn ảnh đầu tiên, chạy thẳng tới video + assemble.
- `submit: false` (hoặc bỏ trống) — tạo draft, chưa enqueue job nào.

**Điều khiển run:**

```bash
# Liệt kê / chi tiết (chi tiết gồm cả scenes + jobs)
curl -s -H "$AUTH" "$BASE/api/runs?workspaceId=<workspaceId>"
curl -s -H "$AUTH" $BASE/api/runs/<runId>

# Submit draft / continue sau review / stop / assemble thủ công
curl -s -X POST -H "$AUTH" $BASE/api/runs/<runId>/submit
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"acknowledgeCredits":true}' $BASE/api/runs/<runId>/continue
curl -s -X POST -H "$AUTH" $BASE/api/runs/<runId>/stop
curl -s -X POST -H "$AUTH" $BASE/api/runs/<runId>/assemble
```

Trạng thái run: `draft` → `queued` → `images_running` → `awaiting_review` → `videos_running` → `assembling` → `success` / `partial` / `failed` / `stopped`.

### 3.7. Scenes

```bash
# Sửa nội dung scene (duration 3-15 giây, references tối đa 7 asset)
curl -s -X PATCH -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"image_prompt":"prompt moi","video_prompt":"camera moi","duration":6,"enabled":true,"references":["<assetId>"]}' \
  $BASE/api/scenes/<sceneId>

# Chọn ảnh đại diện cho scene (khi review mode) — asset phải là image generated của scene đó
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"assetId":"<assetId>"}' \
  $BASE/api/scenes/<sceneId>/select-image
```

### 3.8. Jobs

```bash
# 200 job gần nhất
curl -s -H "$AUTH" $BASE/api/jobs

# Chi tiết job (gồm stdout/stderr tail, result)
curl -s -H "$AUTH" $BASE/api/jobs/<jobId>

# Tải file output của job
curl -s -H "$AUTH" $BASE/api/jobs/<jobId>/files/<filename> -o out.mp4
```

Trạng thái job: `queued` → `running` → `success` / `failed` / `stopped` / `timeout` / `interrupted` / `skipped`.

### 3.9. Asset actions (post-processing)

```bash
# Upscale image 2k/4k (image quota)
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"action":"upscale-image","profile":"luffyorhuy-02","settings":{"scale":"4k"}}' \
  $BASE/api/assets/<assetId>/actions

# Upscale video (TỐN CREDITS)
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"action":"upscale-video","profile":"luffyorhuy-02","acknowledgeCredits":true,"settings":{"scale":"1080p"}}' \
  $BASE/api/assets/<assetId>/actions

# Edit video bằng prompt (TỐN CREDITS)
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"action":"edit-video","profile":"luffyorhuy-02","acknowledgeCredits":true,"settings":{"prompt":"make it black and white"}}' \
  $BASE/api/assets/<assetId>/actions

# Extend video (TỐN CREDITS)
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"action":"extend-video","profile":"luffyorhuy-02","acknowledgeCredits":true,"settings":{"prompt":"continue the scene","duration":7}}' \
  $BASE/api/assets/<assetId>/actions

# Captions — chạy local, KHÔNG tốn credits
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"action":"captions","settings":{"position":"bottom"}}' \
  $BASE/api/assets/<assetId>/actions

# Assemble nhiều clip — chạy local, KHÔNG tốn credits
curl -s -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"action":"assemble","settings":{"assetIds":["<id1>","<id2>","<id3>"]}}' \
  $BASE/api/assets/<assetId>/actions
```

Actions trả `202` + object `job` — poll `GET /api/jobs/<jobId>` tới khi terminal.

## 4. Ví dụ Python

File mẫu: [`examples/studio_api_example.py`](examples/studio_api_example.py). Tóm tắt:

```python
import os, time, urllib.request, json
from pathlib import Path

BASE = os.environ.get("GFLOW_STUDIO_URL", "http://127.0.0.1:8789")
TOKEN = os.environ.get("FLOW_UI_TOKEN") or (
    Path(os.environ["LOCALAPPDATA"]) / "gflow-studio-ui" / "ui-token.txt"
).read_text().strip()

def api(method, path, body=None):
    req = urllib.request.Request(
        f"{BASE}{path}",
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req) as res:
        return json.loads(res.read())

def wait_run(run_id, timeout=1800):
    deadline = time.time() + timeout
    while time.time() < deadline:
        run = api("GET", f"/api/runs/{run_id}")["run"]
        if run["status"] in ("success", "partial", "failed", "stopped"):
            return run
        time.sleep(5)
    raise TimeoutError(run_id)

# Text-to-image rồi chờ kết quả
run = api("POST", "/api/runs", {
    "workspaceId": "<workspaceId>",
    "kind": "generation",
    "settings": {"profile": "luffyorhuy-02"},
    "input": {"mode": "image-t2i", "prompts": ["a cat in neon city"], "model": "nano2"},
})["run"]
final = wait_run(run["id"])
print(final["status"])
```

## 5. Thay thế tiện hơn curl

- **CLI cho agent/script:** `node cli/gflow-studio.js --help` — output JSON, có `run wait` polling sẵn, tự đọc token file.
- **Thư viện Node:** `client/studio-client.js` — `import StudioClient`, có `waitForRun`/`waitForJob`.

## 6. Server trên laptop Linux (100.86.112.125)

Studio cũng chạy trên laptop Ubuntu trong tailnet — truy cập từ mọi thiết bị tailnet:

```
Base URL: http://100.86.112.125:8789
Token: giống token máy Windows (cùng 1 token)
```

- systemd service `gflow-studio` (auto-start khi boot, auto-restart): `sudo systemctl status gflow-studio`
- Code: `/home/huy/gflow-studio`, output: `/home/huy/gflow-studio-output`
- Profile gflow: `luffyorhuy-02` (account jsjsbsisvsh, 250 credits lúc setup)
- Xác thực lại session nếu hết hạn: `gflow auth renew` chạy headless được; nếu cần login lại hoàn toàn thì dùng nút **Thêm tài khoản** trong web UI (remote login qua noVNC, cần `sudo apt install xvfb x11vnc` trên laptop) — không cần SSH nữa
- Đồng bộ session Google bằng cookie sync: `node scripts/sync-cookies.mjs --profile luffyorhuy-02 --to http://100.86.112.125:8789`. **Thực nghiệm 2026-12-10**: cơ chế inject hoàn hảo nhưng Google từ chối session transplant cross-machine (xóa cookie ngay lần contact đầu, cả headed lẫn headless) — same-machine thì được. Coi đây là phương án dự phòng, đường chính là remote login qua noVNC.
- Tạo API key cho máy khác trong tailnet: panel **API keys** trong web UI hoặc `POST /api/keys` (mục 3.1b)
- Caveat: sau khi laptop reboot, cookie X11 thay đổi — các thao tác cần browser UI có thể phải merge lại cookie; generation direct-HTTP không ảnh hưởng

CLI/Client trỏ sang laptop bằng env:

```bash
export GFLOW_STUDIO_URL=http://100.86.112.125:8789
node cli/gflow-studio.js health
```
