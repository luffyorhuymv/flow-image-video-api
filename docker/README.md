# gFlow Studio trên Docker

Toàn bộ stack trong một container: studio server (Node) + `gflow` CLI + Chrome thật chạy headed dưới Xvfb.

> **Giới hạn kiến trúc:** chỉ amd64. `google-chrome-stable` không có bản arm64 (không chạy được trên ARM VPS / Raspberry Pi / Apple Silicon trừ khi qua emulation — không khuyến nghị).

## Yêu cầu

- Docker + Docker Compose plugin trên server Linux
- Một tài khoản Google có quyền dùng Flow (labs.google / flow.google.com)
- amd64

## Nhanh

```bash
cp docker/.env.example .env
# sửa .env: bắt buộc FLOW_UI_TOKEN (openssl rand -hex 32), nên có VNC_PASSWORD

docker compose build

# Đăng nhập Google MỘT LẦN — xem mục Authentication bên dưới
docker compose run --rm --service-ports login

docker compose up -d studio

# Kiểm tra
curl -H "Authorization: Bearer $FLOW_UI_TOKEN" http://127.0.0.1:8789/api/health
```

## Authentication — phần duy nhất cần làm tay

`gflow` điều khiển Flow bằng **Chrome thật đã đăng nhập tài khoản Google của bạn**. Session nằm trong volume `gflow-data` (`/data/gflow`), nên chỉ cần login một lần — rebuild hay upgrade image không mất.

Có 3 cách, theo thứ tự khuyến nghị:

### 1. Login qua VNC (server headless, không copy được profile)

```bash
docker compose run --rm --service-ports login
```

Container bật Xvfb + x11vnc + Chrome hiện form đăng nhập Google. Từ máy bạn:

```bash
ssh -L 5900:127.0.0.1:5900 user@server
```

rồi mở VNC client (RealVNC, TigerVNC...) tới `127.0.0.1:5900`, đăng nhập Google trong cửa sổ Chrome. Đăng nhập xong đóng Chrome / Ctrl+C là xong. **Đặt `VNC_PASSWORD` trong `.env`** — nếu không display không có mật khẩu.

### 2. Copy profile từ máy Linux đã login sẵn

Nếu đã có `gflow` chạy trên máy Linux khác (ví dụ laptop Ubuntu trong tailnet):

```bash
# Trên máy nguồn — GFLOW_CLI_HOME mặc định ~/.local/share/gflow-cli (hoặc ~/.config/gflow-cli)
tar czf gflow-profile.tgz -C ~ .local/share/gflow-cli 2>/dev/null || tar czf gflow-profile.tgz -C ~ .config/gflow-cli

# Copy lên server, bung vào volume
scp gflow-profile.tgz user@server:
ssh user@server '
  docker volume create flow_gflow-data >/dev/null
  docker run --rm -v flow_gflow-data:/data -v ~:/host alpine sh -c "
    mkdir -p /data/gflow && tar xzf /host/gflow-profile.tgz -C /tmp &&
    cp -r /tmp/.local/share/gflow-cli/. /data/gflow/ 2>/dev/null ||
    cp -r /tmp/.config/gflow-cli/. /data/gflow/"
'
```

> Chính xác hơn: kiểm tra `gflow doctor` hoặc `echo $GFLOW_CLI_HOME` trên máy nguồn để biết đúng thư mục home, rồi copy nguyên cây thư mục đó vào `/data/gflow` trong volume.

### 3. Copy từ Windows — KHÔNG hoạt động

Upstream ghi rõ: Chrome trên Windows niêm phong cookie store bằng **DPAPI**, gắn với user account Windows. Profile copy từ Windows sang không đọc được. Đừng thử — dùng cách 1 hoặc 2.

### Sau login

```bash
docker compose run --rm gflow gflow auth status    # xác nhận session
docker compose run --rm gflow gflow credits user   # xem credit, $0
```

Session Google có thể hết hạn sau vài tuần/tháng. Refresh không cần login lại:

```bash
docker compose run --rm gflow gflow auth renew    # headless, chạy định kỳ được
```

Nếu `auth renew` không cứu được thì login lại theo cách 1.

## Vận hành

```bash
docker compose up -d studio        # chạy server (auto-restart)
docker compose logs -f studio      # xem log
docker compose down                # dừng
docker compose build --no-cache    # rebuild sau khi sửa code
```

API mặc định bind `127.0.0.1:8789` trên host — chỉ loopback. Để truy cập từ xa, dùng **Tailscale Serve** hoặc reverse proxy có TLS, đừng publish thẳng ra public interface: token là lớp bảo vệ duy nhất.

Với Tailscale trên host:

```bash
tailscale serve --bg 8789
# rồi truy cập https://<machine>.<tailnet>.ts.net từ mọi thiết bị tailnet
```

CLI/client trỏ vào server:

```bash
export GFLOW_STUDIO_URL=http://127.0.0.1:8789    # hoặc URL tailscale
export FLOW_UI_TOKEN=<token trong .env>
node cli/gflow-studio.js health
```

## Upgrade gflow-cli

Version pin trong `docker/Dockerfile` (`ARG GFLOW_VERSION`). Bump rồi rebuild — layer Chrome cache sẵn nên chỉ mất vài giây ở layer pip:

```bash
docker compose build --build-arg GFLOW_VERSION=0.117.0
docker compose up -d studio
```

## Nén/giải phóng dữ liệu

Mọi thứ quan trọng nằm trong volume `gflow-data`:

```
/data/gflow    session Google, Chrome profiles, SQLite catalog của gflow
/data/output   media gflow sinh ra
/data/studio   studio.db, assets, runs của studio server
```

Backup: `docker run --rm -v flow_gflow-data:/data -v $PWD:/backup alpine tar czf /backup/gflow-data-backup.tgz -C /data .`

## Headless vs headed trong container

Không cần quan tâm trong vận hành thường ngày, nhưng để debug thì:

- `image t2i`, `video t2v` (các shape đã đo) chạy **headless direct-HTTP** — browser chỉ mở headless để mint reCAPTCHA token, request đi thẳng bằng HTTP. Không cần display.
- Các lệnh cần UI (upscale 2k, project create, auth login...) chạy **headed** — Chrome mở thật trên Xvfb (display `:99` trong container). Xvfb là X server thật, không phải `--headless`, nên Google không reject.
- Entrypoint khởi động Xvfb sẵn cho mọi service nên cả hai đường đều hoạt động mà không cần cấu hình gì.

## Troubleshooting

| Triệu chứng | Nguyên nhân / xử lý |
|---|---|
| `gflow auth status` báo no session | Chưa login hoặc copy profile sai chỗ — phải nằm trong `/data/gflow` của volume |
| Login VNC chỉ thấy màn hình đen | Chrome chưa kịp mở, đợi vài giây; hoặc x11vnc chưa attach — xem log container |
| Generation fail `TimeoutError` lúc chọn model | Thường do browser cold start — retry. Nếu lặp lại mãi: `docker compose run --rm gflow gflow doctor` |
| `Unauthorized` khi gọi API | Thiếu/sai `FLOW_UI_TOKEN` — server log có ghi rõ |
| Container restart liên tục | `docker compose logs studio` — thường do thiếu `FLOW_UI_TOKEN` trong `.env` |
| Xác nhận Chrome trong container sạch fingerprint | `docker compose run --rm gflow google-chrome --version` phải ra bản mới nhất; Chromium không được chấp nhận |
