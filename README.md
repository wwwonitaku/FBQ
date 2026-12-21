# Hội Nhiệm Vụ

Ứng dụng giao nhiệm vụ tương tác mạng xã hội (bình luận, chia sẻ, theo dõi), có tài khoản xu, ngân sách treo, xác nhận hoàn thành, hoàn tiền khi hết hạn và xử lý tranh chấp. `index.html` là giao diện HTML/JavaScript; `server.js` là API Express chạy trên Render; `apps-script/Code.gs` là cầu nối Google Sheets.

## Cấu trúc Google Sheets

Tạo một Spreadsheet mới. Apps Script tự tạo bốn tab và tiêu đề khi chạy lần đầu:

- `Account`: `uid, username, password, name, fid, balance, locked, banned, banReason, createdAt`
- `Tasks`: `id, uid, commentText, url, action, reward, slots, durationHours, createdAt, expiresAt, status, updatedAt` (`uid` là chủ nhiệm vụ; `commentText` là câu mẫu bắt buộc cho nhiệm vụ bình luận)
- `Submissions`: `id, taskId, wid, status, evidence, note, createdAt, completedAt, disputeReason, disputedAt, resolvedAt, reason` (`wid` là UID người làm)
- `Ledger`: `id, uid, type, amount, taskId, submissionId, createdAt`

Mật khẩu lưu dưới dạng hash scrypt có salt. `uid` tài khoản là số tăng dần duy nhất; `username` không phân biệt hoa thường và phải duy nhất. `Account.createdAt`, thời gian Task và Submission lưu dưới dạng Unix timestamp milliseconds (số). ID Task và Submission là số tăng dần; `taskId` trỏ tới ID Task, còn `wid` trỏ tới UID tài khoản. Apps Script chuyển dữ liệu ngày dạng chuỗi cũ sang milliseconds và đổi ID Task/Submission cũ sang số khi chạy. `balance` là xu khả dụng, `locked` là xu đang treo. Tạo nhiệm vụ sẽ chuyển `reward × slots` từ `balance` sang `locked`. Duyệt lượt trả thưởng từ `locked`; phần slot chưa có lượt sẽ hoàn lại khi hết hạn. Lượt đã bấm gửi hoàn thành nhưng chưa được chủ xác nhận sẽ tự được duyệt khi nhiệm vụ hết hạn. Lượt chỉ mới nhận nhưng chưa gửi hoàn thành không được trả xu.

Tài khoản mới bắt đầu với 0 xu. Để cấp xu ban đầu (ví dụ 100), sửa `balance` của tài khoản trong `Account` và giữ `locked` ở 0. Khi đổi số dư thủ công, hãy đảm bảo Render không đang chạy hoặc khởi động lại service sau khi sửa để tránh ghi đè từ bộ nhớ đang chạy. Đây là thao tác quản trị thủ công; chưa có nạp/rút xu tự động.

## Cài Apps Script

1. Lấy Spreadsheet ID từ URL dạng `https://docs.google.com/spreadsheets/d/SPREADSHEET_ID/edit`.
2. Mở **Extensions → Apps Script**, dán nội dung từ file Apps Script được lưu riêng trong workspace của ứng dụng. Apps Script source không nằm trong repository backend FBQ.
3. Điền `SHEET_ID` và một `API_SECRET` dài, ngẫu nhiên.
4. Chọn **Deploy → New deployment → Web app**, đặt **Execute as: Me**, **Who has access: Anyone**. Chấp thuận quyền Google Sheets khi được hỏi và sao chép URL `/exec`.
5. Mỗi lần sửa Apps Script, tạo version mới qua **Deploy → Manage deployments → Edit → New version**.

## Deploy Render

Tạo Web Service từ repository, Root Directory là thư mục `AI/5` nếu repository chứa nhiều ứng dụng. Dùng `npm install` và `npm start`, hoặc cấu hình từ `render.yaml`. Thiết lập biến môi trường:

- `GOOGLE_SCRIPT_URL`: URL web app `/exec`.
- `SHEET_API_SECRET`: giống `API_SECRET` trong Apps Script.
- `AUTH_SECRET`: bí mật riêng, ngẫu nhiên, dài để ký token.
- `ADMIN_SECRET`: bí mật riêng để gọi endpoint xử lý tranh chấp.
- `ALLOWED_ORIGINS`: domain frontend, nhiều domain cách nhau bằng dấu phẩy; có thể bỏ trống nếu trang được Render phục vụ cùng origin.
- `SYNC_INTERVAL_MS`: mặc định 300000 (5 phút).

Kiểm tra `/api/health`; cần có `loaded: true` và `syncError: null`. Dùng một Render instance vì trạng thái đang chạy trong RAM, giống mô hình GOAT. Dữ liệu thay đổi được gom và đồng bộ Sheets theo chu kỳ; nếu tiến trình dừng trước lần đồng bộ kế tiếp, các thay đổi mới nhất có thể mất. Với xu có giá trị thực, nên nâng cấp sang cơ sở dữ liệu giao dịch trước khi vận hành thương mại.

## API chính

- `POST /api/auth/signup` `{username,password,name}`
- `POST /api/auth/login` `{username,password}`
- `GET /api/auth/me`, `GET /api/account` — Bearer token
- `GET /api/tasks`, `GET /api/tasks?mine=1`
- `POST /api/tasks` `{url,action,reward,slots,durationHours}` (nhiệm vụ theo dõi tự dùng `Account.fid`) — Bearer token
- `POST /api/tasks/:id/claim` — người làm nhận lượt
- `POST /api/submissions/:id/complete` `{evidence,note}` — gửi hoàn thành
- `POST /api/submissions/:id/decision` `{decision:"approve"}` hoặc `{decision:"dispute",reason}` — chủ nhiệm vụ
- `GET /api/submissions/mine`, `GET /api/submissions/received` — Bearer token
- `GET /api/admin/disputes` — header `X-Admin-Secret`
- `POST /api/admin/disputes/:id/resolve` `{result:"worker"|"owner",reason}` — header `X-Admin-Secret`

Quản trị kết luận `worker` sẽ trả xu cho người làm và khóa chủ đã báo sai khỏi hệ thống nhiệm vụ. Kết luận `owner` sẽ hoàn xu cho chủ và khóa người làm khỏi nhận nhiệm vụ. Báo cáo của chủ được giữ ở trạng thái tranh chấp cho tới khi admin xử lý.

Nhiệm vụ bình luận cần thêm `commentText` (1–500 ký tự); giao diện bỏ tiêu đề tùy chỉnh, hiện loại nhiệm vụ và câu mẫu. Người làm cần dùng chính xác câu mẫu và gửi minh chứng cho chủ nhiệm vụ xác nhận. Nhiệm vụ theo dõi dùng `Account.fid` của chủ nhiệm vụ làm hồ sơ Facebook đích; điền fid trực tiếp trong Google Sheet trước khi tạo loại nhiệm vụ này.

## Quy tắc vận hành

Ứng dụng có luồng tranh chấp và evidence, nhưng không tự xác minh bình luận/chia sẻ trên Facebook; chủ bài và admin cần kiểm tra minh chứng. Không có API Facebook, OAuth Facebook, nạp/rút xu, công cụ admin trực quan hay chống gian lận nhiều instance trong phiên bản này. `ADMIN_SECRET` phải được giữ riêng tư. Hãy xem điều khoản nền tảng mạng xã hội và chính sách cộng đồng trước khi mở cho người dùng.
