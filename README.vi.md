# turnless

**Giảm số lượt (turn) và token cho Claude Code, Cursor & OMP.**

[English (README.md)](README.md) · [Chính sách bảo mật](SECURITY.md) · [Đóng góp](CONTRIBUTING.md)

`turnless` là bộ công cụ MCP TypeScript **không phụ thuộc runtime bên ngoài (0 runtime dependencies)** gồm 5 tool gộp thao tác có giới hạn kích thước đầu ra (`batch_search`, `outline`, `read_ranges`, `apply_edits`, `run_checks`), hook/extension tạo workspace snapshot lúc mở phiên, và bộ rule điều hướng công cụ cho **Claude Code**, **Cursor** và **OMP (Oh My Pi)**.

---

## Vì sao dùng `turnless` (và kỳ vọng thực tế)

Mỗi AI coding harness có điểm nghẽn khác nhau:

- **Claude Code & Cursor** đã hỗ trợ gọi nhiều tool song song trong một turn và không có bước cloud safety review cho từng tool call. Lợi ích thực tế đến từ **gộp các chuỗi tìm kiếm / kiểm tra / audit nhiều bước**, **gộp sửa nhiều file kèm lệnh `verify` trong một lần gọi**, **giới hạn dung lượng output chống tràn context** (mặc định `8,000` ký tự / `65,536` byte), và **bỏ qua lượt dò cấu trúc repo ban đầu** nhờ session-start snapshot.
- **OMP (Oh My Pi)** có mật độ chuỗi gọi tool tuần tự cao hơn nhiều trong transcript thực tế, nên việc gộp tìm kiếm, đọc file và kiểm tra giúp giảm đáng kể tổng số tool call.

Mọi số liệu bên dưới đều được đo trực tiếp trên bộ benchmark của repo này — không hứa hẹn con số "nhanh hơn X%" trước khi đo.

---

## Cài đặt nhanh

Yêu cầu **Node.js >= 20**.

```bash
# Cài đặt cho host bạn dùng (mặc định ở scope user)
npx turnless install --host claude
npx turnless install --host cursor
npx turnless install --host omp

# Kiểm tra MCP stdio server, đủ 5 tool, rule và session-start snapshot
npx turnless doctor --host claude

# Gỡ cài đặt sạch phần của turnless (giữ nguyên MCP và hook sẵn có)
npx turnless uninstall --host claude
```

### Tùy chọn CLI

- `--host <claude|cursor|omp>` — host mục tiêu (bắt buộc cho `install`, `doctor`, `uninstall`)
- `--scope <user|project>` — cài ở user home (`~/.claude`, `~/.cursor`, `~/.omp/agent`) hoặc project hiện tại
- `--dry-run` — xem trước thay đổi mà không ghi file
- `--json` — xuất kết quả `install` / `doctor` dạng JSON
- `turnless serve` — chạy trực tiếp MCP JSON-RPC 2.0 stdio server
- `turnless snapshot [--cwd <dir>]` — in workspace snapshot chỉ-đọc

### Chế độ Plugin cho Claude Code

Bạn cũng có thể nạp plugin trực tiếp mà không sửa `~/.claude.json`:

```bash
claude --plugin-dir ./claude-plugin
```

---

## Cấu hình cài đặt theo từng Host

| Host | Đăng ký MCP | Session-Start Snapshot | Rule điều hướng |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `~/.claude.json` (`mcpServers.turnless`) + plugin files | `~/.claude/settings.json` (`SessionStart` hook) | `~/.claude/rules/turnless.md` |
| **Cursor** | `~/.cursor/mcp.json` (`mcpServers.turnless`) | `~/.cursor/hooks.json` (`sessionStart` hook) | `~/.cursor/rules/turnless.mdc` (`alwaysApply: true`) |
| **OMP** | `~/.omp/agent/mcp.json` (`mcpServers.turnless`) | `~/.omp/agent/extensions/turnless-snapshot.js` (`before_agent_start`) | `~/.omp/agent/rules/turnless.md` (`alwaysApply: true`) |

Mọi thao tác gộp JSON đều tạo bản sao lưu `.bak-turnless` một lần và giữ nguyên toàn bộ MCP server / hook sẵn có của người dùng.

---

## 5 MCP Tool

Mọi tool đều kiểm tra ranh giới thư mục `cwd` (`resolveSafePath`) và giới hạn kích thước kết quả (`capOutput`, mặc định `8,000` ký tự, tối đa `32,000` ký tự).

| Tool | Công dụng | Tham số chính |
| :--- | :--- | :--- |
| `batch_search` | Chạy 1–20 truy vấn `text`, `regex`, `glob`, hoặc `git` chỉ-đọc trong 1 lần gọi (ưu tiên `rg` nếu có, tự fallback sang pure-Node) | `queries`, `cwd`, `maxChars` |
| `outline` | Trích xuất cấu trúc symbol và dải dòng `[startLine, endLine]` (1-based) cho 1–40 file (TS/JS, Python, Go, Rust, Java/C#/PHP, MD, JSON, YAML, CSS, HTML) | `paths`, `cwd`, `maxChars` |
| `read_ranges` | Đọc nhiều đoạn dòng trên nhiều file (`files` hoặc chuỗi ngắn `"src/a.ts:1-40,90-120"`) | `files` / `specs`, `cwd`, `maxChars` |
| `apply_edits` | Sửa/tạo nhiều file nguyên tử (`dryRun`, giữ nguyên CRLF/LF, rollback khi lỗi) + tùy chọn chạy `verify` ngay sau khi sửa | `edits`, `dryRun`, `verify`, `verifyTimeoutSec`, `maxChars` |
| `run_checks` | Chạy đồng thời 1–12 lệnh (`concurrency` 1–8) với đầu ra `compact` gọn lỗi hoặc `full` | `commands`, `concurrency`, `timeoutSec`, `outputMode`, `maxChars` |

---

## Mô hình bảo mật

Do MCP tool chạy ngoài lớp hook Bash mặc định của host, `turnless` tự áp đặt lớp phòng thủ fail-closed ([SECURITY.md](SECURITY.md)):

- **Khóa phạm vi thư mục & symlink:** `resolveSafePath` phân giải `realpath` tới thư mục cha tồn tại gần nhất, chặn `..`, đường dẫn tuyệt đối/UNC ngoài workspace, ký tự null, và symlink/junction trỏ ra ngoài `cwd`.
- **Danh sách chặn lệnh mặc định:** `run_checks` và `apply_edits.verify` chặn xóa đệ quy (`rm -rf`, `del /s`, `rd /s`, `Remove-Item -Recurse -Force`), format ổ đĩa (`mkfs`, `dd of=/dev/`), leo thang quyền (`sudo`, `su`, `doas`, `runas`), `chmod 777`, tắt máy / `taskkill /f`, lệnh git phá hủy hoặc đẩy ra ngoài (`git push`, `git reset --hard`, `git clean -f`, `git branch -D`), `npm publish`, `curl | sh`, `iwr | iex`, `eval`/`Invoke-Expression`, SQL phá hủy (`DROP DATABASE`, `DROP TABLE`, `TRUNCATE TABLE`), và fork bomb. Có thể bổ sung qua `TURNLESS_EXTRA_DENY`.
- **Allowlist cho Git chỉ-đọc:** `batch_search(type: "git")` chặn metacharacter shell và chỉ chạy `execArgs('git', ..., { shell: false })` với danh sách subcommand/flag chỉ-đọc hợp lệ.
- **Bảo vệ bí mật ở Snapshot:** `buildWorkspaceSnapshot` bỏ qua toàn bộ file `.env*`.

---

## Kết quả Benchmark đo được

### 1. Phân tích Transcript Offline (786 phiên thực tế)

Đo bằng `benchmark/offline-analyze.ts` trên transcript `.jsonl` thực tế của Claude Code và OMP (`benchmark/results/offline-summary.json`, đã ẩn toàn bộ đường dẫn/prompt):

| Host | Số phiên | Tổng Tool Call | Dự kiến sau Turnless | Số Call tiết kiệm | Turn ước tính tiết kiệm | Output quá lớn (>8k ký tự) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Claude Code** | 635 | 75,908 | 72,777 | 3,131 (**4.1%**) | 1,512 | 2,787 |
| **OMP** | 151 | 16,058 | 7,443 | 8,615 (**53.6%**) | 2,653 | 1,487 |
| **Tổng hợp** | **786** | **91,966** | **80,220** | **11,746 (12.8%)** | **4,165** | **4,274** |

> Lưu ý: Số liệu offline là ước tính từ mẫu cụm gọi tool (`estimatedOnly: true`), không phải telemetry thanh toán API.

### 2. Benchmark A/B Trực tiếp (`claude -p`, 6 tác vụ)

Đo bằng `benchmark/live-ab.ts` trên các bản sao độc lập của repo mẫu TypeScript 16 file (`benchmark/results/live-ab-summary.json`), so sánh tool mặc định (`control`) với `turnless` MCP + routing rules + workspace snapshot:

| Tác vụ | Control Đạt | Turnless Đạt | Turn Control | Turn Turnless | Chênh lệch Turn | Thời gian Control | Thời gian Turnless |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: |
| `t1-symbol-audit` | Đạt | Đạt | 7 | 4 | **-3 (-42.9%)** | 17.0s | 22.0s |
| `t2-cross-file-rename` | Đạt | Đạt | 3 | 3 | 0 (0.0%) | 13.9s | 14.0s |
| `t3-bugfix-and-verify` | Đạt | Đạt | 5 | 7 | +2 (+40.0%) | 19.7s | 24.3s |
| `t4-multi-check-triage` | Đạt | Đạt | 5 | 3 | **-2 (-40.0%)** | 19.0s | 15.8s |
| `t5-add-feature-endpoint` | Đạt | Đạt | 12 | 12 | 0 (0.0%) | 37.4s | 40.3s |
| `t6-config-and-git-inspect` | Đạt | Đạt | 5 | 4 | **-1 (-20.0%)** | 14.8s | 16.0s |
| **Tổng (6/6 đạt)** | **6/6** | **6/6** | **37** | **33** | **-4 (-10.8%)** | **121.7s** | **132.3s** |

**Nhận xét thẳng thắn:**
- Các tác vụ **đọc, audit nhiều file và tổng hợp lỗi nhiều lệnh** (`t1`, `t4`, `t6`) giảm **20%–42.9% số lượt** nhờ `batch_search`, `outline`, `read_ranges` và `run_checks`.
- Các tác vụ **sửa nhiều file trên Claude Code** (`t2`, `t3`, `t5`) tương đương về trung bình do Claude Code đã gọi song song nhiều `Edit` trong cùng một turn, còn trên phiên ngắn 15–40s thì chi phí schema MCP nhỉnh hơn nhẹ (`$8.02` control vs `$8.09` turnless cho cả 6 tác vụ).

---

### Chạy lại Benchmark

```bash
npm run verify

# Phân tích transcript offline (đọc ~/.claude/projects và ~/.omp/agent/sessions cục bộ)
npm run bench:offline -- --out benchmark/results/offline-summary.json

# Benchmark A/B trực tiếp (cần đăng nhập Claude Code CLI và dùng quota)
npm run bench:live -- --out benchmark/results/live-ab-summary.json
```

---

## Giấy phép

[MIT](LICENSE)
