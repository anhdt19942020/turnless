# turnless

**Giảm số lượt (turn) và token trên 8 AI coding harness.**

[English (README.md)](README.md) · [Changelog](CHANGELOG.md) · [Chính sách bảo mật](SECURITY.md) · [Đóng góp](CONTRIBUTING.md)

`turnless` là bộ công cụ MCP TypeScript **không phụ thuộc runtime bên ngoài (0 runtime dependencies)** gồm 5 tool gộp thao tác có giới hạn kích thước đầu ra (`batch_search`, `batch_outline`, `batch_read`, `batch_edit`, `batch_check` — tổng schema `tools/list` **7,610 byte**), workspace snapshot lúc mở phiên, và bộ rule điều hướng công cụ cho **Claude Code**, **Cursor**, **OMP (Oh My Pi)**, **Antigravity (`agy`)**, **Codex CLI**, **DeepSeek Harness (`dsh`)**, **Gemini CLI** và **OpenCode**.

---

## Vì sao dùng `turnless` (và kỳ vọng thực tế)

Mỗi AI coding harness có điểm nghẽn khác nhau:

- **Claude Code & Cursor** đã hỗ trợ gọi nhiều tool song song trong một turn và không có bước cloud safety review cho từng tool call. Lợi ích thực tế đến từ **gộp các chuỗi tìm kiếm / kiểm tra / audit nhiều bước**, **đọc thẳng symbol theo tên hoặc nhiều đoạn dòng trong 1 lần gọi**, **gộp sửa nhiều file kèm lệnh `verify`**, **giới hạn dung lượng output chống tràn context** (mặc định `8,000` ký tự / `65,536` byte), và **bỏ qua lượt dò cấu trúc repo ban đầu** nhờ session-start snapshot.
- **OMP (Oh My Pi)** và **Antigravity** có mật độ chuỗi đọc/tìm tuần tự cao hơn nhiều trong transcript thực tế, nên việc gộp tìm kiếm, outline, đọc file và kiểm tra giúp giảm đáng kể tổng số tool call.

Mọi số liệu bên dưới đều được đo trực tiếp trên bộ benchmark của repo này — không hứa hẹn con số "nhanh hơn X%" trước khi đo.

---

## Turnless hoạt động thực tế

**Một lần gọi MCP, ba truy vấn.** Lần chạy `batch_search` này gộp tìm văn bản, lọc file test theo glob và liệt kê file được Git theo dõi bằng lệnh chỉ đọc.

![Batch search trả về ba nhóm kết quả trong một lần gọi: vị trí symbol, file test khớp mẫu và các file tool được Git theo dõi](assets/demo/batch-search.png)

**Workspace snapshot.** Đoạn trích cho thấy stack, các lệnh npm và cấu trúc repo mà phiên làm việc có thể nhận ngay khi bắt đầu.

![Workspace snapshot của repo Turnless, gồm TypeScript, các lệnh npm và thư mục mã nguồn, kiểm thử](assets/demo/workspace-snapshot.png)

---

## Cài đặt nhanh

Yêu cầu **Node.js >= 20**.

```bash
# Cài đặt cho host bạn dùng (mặc định ở scope user)
npx turnless install --host claude
npx turnless install --host cursor
npx turnless install --host omp
npx turnless install --host antigravity   # alias: agy
npx turnless install --host codex
npx turnless install --host deepseek      # alias: dsh
npx turnless install --host gemini
npx turnless install --host opencode

# Kiểm tra MCP stdio server, đủ 5 tool, rule và session-start snapshot
npx turnless doctor --host codex

# Gỡ cài đặt sạch phần của turnless (giữ nguyên cấu hình, hook và comment sẵn có)
npx turnless uninstall --host codex
```

### Tùy chọn CLI

- `--host <claude|cursor|omp|antigravity|codex|deepseek|gemini|opencode>` — host mục tiêu (`agy` -> `antigravity`, `dsh` -> `deepseek`)
- `--scope <user|project>` — cài ở user home hoặc project hiện tại
- `--dry-run` — xem trước thay đổi mà không ghi file
- `--json` — xuất kết quả `install` / `doctor` dạng JSON
- `turnless serve [--cwd <dir>] [--snapshot-instructions] [--multi-workspace] [--claude]` — chạy trực tiếp MCP JSON-RPC 2.0 stdio server (tùy chọn gắn workspace snapshot vào `initialize.instructions` hoặc bật chế độ kiểm tra `cwd` đa-workspace)
- `turnless snapshot [--cwd <dir>]` — in workspace snapshot chỉ-đọc

### Chế độ Plugin cho Claude Code

Bạn cũng có thể nạp plugin trực tiếp mà không sửa `~/.claude.json`:

```bash
claude --plugin-dir ./claude-plugin
```

---

## Cấu hình cài đặt theo từng Host

Mọi thao tác cập nhật file có sẵn (JSON, TOML, Cordis YAML, hoặc `AGENTS.md`/`GEMINI.md` dùng chung) đều tạo bản sao lưu `.bak-turnless` một lần, ghi atomic và giữ nguyên comment cũng như nội dung của người dùng. Các file Markdown dùng chung được quản lý bằng marker block (`<!-- turnless:start -->...<!-- turnless:end -->`) để `uninstall` chỉ xóa đúng phần của `turnless`.

| Host | Alias | Đăng ký MCP (`user` / `project`) | Session-Start Snapshot | Rule điều hướng |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code** | — | `~/.claude.json` / `.mcp.json` (`mcpServers.turnless`) | `settings.json` (`SessionStart` hook) | `rules/turnless.md` |
| **Cursor** | — | `~/.cursor/mcp.json` / `.cursor/mcp.json` | `hooks.json` (`sessionStart` hook) | `rules/turnless.mdc` (`alwaysApply: true`) |
| **OMP** | — | `~/.omp/agent/mcp.json` / `.omp/mcp.json` | `extensions/turnless-snapshot.js` (`before_agent_start`) | `rules/turnless.md` (`alwaysApply: true`) |
| **Antigravity** | `agy` | Native plugin `~/.gemini/config/plugins/turnless/` / `.agents/plugins/turnless/` (`mcp_config.json`) | Native plugin `hooks.json` (`SessionStart` -> `injectSteps`) | Native plugin `rules/AGENTS.md` |
| **Codex CLI** | — | `~/.codex/config.toml` / `.codex/config.toml` (`[mcp_servers.turnless]`) | `hooks.json` (`SessionStart` stdout; xác nhận `/hooks` trong Codex TUI nếu được hỏi) | Managed block trong `~/.codex/AGENTS.md` / `./AGENTS.md` |
| **DeepSeek Harness** | `dsh` | `$DSH_HOME/cordis.patch.yml` / `.dsh/cordis.patch.yml` (`@deepseek-ai/dsh-mcp-client`; scope project truyền `--patch .dsh/cordis.patch.yml`) | Native qua MCP `initialize.instructions` (`--snapshot-instructions` -> `ctx.systemPrompt` `mcp:turnless`) | Managed block trong `$DSH_HOME/AGENTS.md` / `./AGENTS.md` |
| **Gemini CLI** | — | `~/.gemini/settings.json` / `.gemini/settings.json` (`mcpServers.turnless`) | `settings.json` (`hooks.SessionStart` -> `additionalContext`) | Managed block trong `~/.gemini/GEMINI.md` / `./GEMINI.md` |
| **OpenCode** | — | `~/.config/opencode/opencode.json` / `./opencode.json` (`mcp.servers.turnless`, `type: "local"`) | `plugins/turnless-snapshot.js` (`experimental.chat.system.transform`) | Managed block trong `~/.config/opencode/AGENTS.md` / `./AGENTS.md` |

---

## 5 MCP Tool

Mọi tool đều kiểm tra ranh giới thư mục `cwd` (`resolveSafePath`) và giới hạn kích thước kết quả (`capOutput`, mặc định `8,000` ký tự, tối đa `32,000` ký tự).

| Tool | Công dụng | Tham số chính |
| :--- | :--- | :--- |
| `batch_search` | Chạy 1–20 truy vấn `text`, `regex`, `glob` (hỗ trợ `caseSensitive`), `fuzzy` (tìm đường dẫn file), hoặc `git` chỉ-đọc (không bắt buộc tiền tố `git`, `timeoutSec` theo từng truy vấn, mặc định 30 giây) trong 1 lần gọi; tìm định nghĩa bao quanh qua gợi ý `content` hoặc đầu ra `symbols` | `queries`, `cwd`, `maxChars` |
| `batch_outline` | Trích xuất cấu trúc symbol và dải dòng `[startLine, endLine]` (1-based) cho 1–40 file (TS/JS, Python, Go, Rust, Java/C#/PHP, MD, JSON, YAML, CSS, HTML) | `paths`, `cwd`, `maxChars` |
| `batch_read` | Đọc nhiều đoạn dòng (`files`/`specs`) và/hoặc tra cứu `symbols` (`"fn"`, `"Class.method"`) trong 1 lần đọc mỗi file, báo rõ trùng tên và gợi ý gần nhất; chỉ truyền `path` thì đọc cả file (vượt ngân sách thì trả phần đầu kèm dải dòng đọc tiếp) | `files` / `specs`, `path`, `symbols`, `cwd`, `maxChars` |
| `batch_edit` | Sửa/tạo nhiều file nguyên tử (`dryRun`, giữ nguyên CRLF/LF, rollback khi lỗi ghi) + tùy chọn chạy `verify` ngay sau khi sửa (verify lỗi thì vẫn giữ thay đổi; dòng đầu output báo trạng thái ghi/verify/rollback) | `edits`, `dryRun`, `verify`, `verifyTimeoutSec`, `maxChars` |
| `batch_check` | Chạy đồng thời 1–12 lệnh (`concurrency` 1–8) với đầu ra `compact` gọn lỗi hoặc `full` | `commands`, `concurrency`, `timeoutSec`, `outputMode`, `maxChars` |

---

### Từ kết quả tìm kiếm đến định nghĩa

Với truy vấn `text` và `regex`, `content` giữ các dòng khớp và có thể gợi ý hàm hoặc phương thức có tên bao quanh khi còn chỗ. Chọn `outputMode: "symbols"` để nhận các vị trí đã gộp thay vì nội dung code. Vị trí không thể xác định chắc chắn sẽ chưa được phân loại; kết quả chưa đầy đủ không chứng minh rằng không còn dòng khớp khác.

Sao chép từng địa chỉ `path:start-end` đầy đủ vào `batch_read.specs` để đọc các định nghĩa trong một lần gọi, với cùng `cwd` như khi tìm kiếm. Địa chỉ ứng với trạng thái file lúc tìm; hãy tìm lại sau khi sửa file. Tên trùng không xác định duy nhất một định nghĩa: dùng địa chỉ trả về hoặc làm rõ sự mơ hồ trước khi đọc theo tên.

Ví dụ, nếu `src/example.ts` có ba dòng sau:

```typescript
export function greet() {
  return "hello";
}
```

Gọi `batch_search` với:

```json
{"queries":[{"type":"text","pattern":"hello","path":"src/example.ts","outputMode":"symbols"}]}
```

Vị trí trả về có `src/example.ts:1-3`. Sao chép địa chỉ đó vào lệnh gọi `batch_read`:

```json
{"specs":["src/example.ts:1-3"]}
```

Hãy dùng địa chỉ từ kết quả tìm kiếm thực tế, thay vì số dòng trong ví dụ.

---

## Mô hình bảo mật

Do MCP tool chạy ngoài lớp hook Bash mặc định của host, `turnless` tự áp đặt lớp phòng thủ fail-closed ([SECURITY.md](SECURITY.md)):

- **Khóa phạm vi thư mục & symlink:** `resolveSafePath` phân giải `realpath` tới thư mục cha tồn tại gần nhất, chặn `..`, đường dẫn tuyệt đối/UNC ngoài workspace, ký tự null, và symlink/junction trỏ ra ngoài `cwd`.
- **Danh sách chặn lệnh mặc định:** `batch_check` và `batch_edit.verify` chặn xóa đệ quy (`rm -rf`, `del /s`, `rd /s`, `Remove-Item -Recurse -Force`), format ổ đĩa (`mkfs`, `dd of=/dev/`), leo thang quyền (`sudo`, `su`, `doas`, `runas`), `chmod 777`, tắt máy / `taskkill /f`, lệnh git phá hủy hoặc đẩy ra ngoài (`git push`, `git reset --hard`, `git clean -f`, `git branch -D`), `npm publish`, `curl | sh`, `iwr | iex`, `eval`/`Invoke-Expression`, SQL phá hủy (`DROP DATABASE`, `DROP TABLE`, `TRUNCATE TABLE`), và fork bomb. Có thể bổ sung qua `TURNLESS_EXTRA_DENY`.
- **Allowlist cho Git chỉ-đọc:** `batch_search(type: "git")` chặn metacharacter shell và chỉ chạy `execArgs('git', ..., { shell: false })` với danh sách subcommand/flag chỉ-đọc hợp lệ.
- **Bảo vệ bí mật ở Snapshot:** `buildWorkspaceSnapshot` bỏ qua toàn bộ file `.env*`.

---

## Kết quả Benchmark đo được

### 1. Phân tích Transcript Offline (858 phiên thực tế)

Đo bằng `benchmark/offline-analyze.ts` trên transcript `.jsonl` thực tế của Claude Code, OMP, Codex CLI và Antigravity (`benchmark/results/offline-summary.json`, đã ẩn toàn bộ đường dẫn/prompt):

| Host | Số phiên | Tổng Tool Call | Dự kiến sau Turnless | Số Call tiết kiệm | Turn ước tính tiết kiệm | Output quá lớn (>8k ký tự) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Claude Code** | 651 | 76,048 | 72,905 | 3,143 (**4.1%**) | 1,516 | 2,800 |
| **OMP** | 155 | 16,605 | 7,589 | 9,016 (**54.3%**) | 2,749 | 1,576 |
| **Antigravity** | 32 | 2,956 | 1,536 | 1,420 (**48.0%**) | 320 | 0 |
| **Codex CLI** | 20 | 618 | 618 | 0 (0.0%) | 0 | 171 |
| **Tổng hợp** | **858** | **96,227** | **82,648** | **13,579 (14.1%)** | **4,585** | **4,547** |

> Lưu ý: Số liệu offline là ước tính từ mẫu cụm gọi tool (`estimatedOnly: true`), không phải telemetry thanh toán API.

### 2. Benchmark A/B Trực tiếp (`claude -p`, 6 tác vụ — Baseline v0.1.0)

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
- Các tác vụ **đọc, audit nhiều file và tổng hợp lỗi nhiều lệnh** (`t1`, `t4`, `t6`) giảm **20%–42.9% số lượt** nhờ `batch_search`, `batch_outline`, `batch_read` và `batch_check`.
- Các tác vụ **sửa nhiều file trên Claude Code** (`t2`, `t3`, `t5`) tương đương về trung bình do Claude Code đã gọi song song nhiều `Edit` trong cùng một turn, còn trên phiên ngắn 15–40s thì chi phí schema MCP nhỉnh hơn nhẹ (`$8.02` control vs `$8.09` turnless cho cả 6 tác vụ).

---

### Chạy lại Benchmark

```bash
npm run verify

# Phân tích transcript offline (đọc Claude, OMP, Codex và Antigravity cục bộ)
npm run bench:offline -- --out benchmark/results/offline-summary.json

# Benchmark A/B trực tiếp (cần đăng nhập CLI và dùng quota)
npm run bench:live -- --host claude --out benchmark/results/live-ab-summary.json
```

---

## Giấy phép

[MIT](LICENSE)
