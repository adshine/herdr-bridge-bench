#include "store.hpp"

#include <sqlite3.h>

#include <chrono>
#include <stdexcept>
#include <type_traits>

#include "json.hpp"

namespace bridge {
namespace {

// Same durability settings as the other bridges, so the comparison is fair.
constexpr const char* setup = R"(
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS panes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  cwd TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'idle',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pane_id TEXT NOT NULL,
  role TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_by_pane ON messages (pane_id, id);
)";

[[noreturn]] void fail(sqlite3* db) { throw std::runtime_error(std::string("sqlite: ") + sqlite3_errmsg(db)); }

/// One run of a prepared statement. Bound text must outlive it.
class Query {
public:
    template <class... Args>
    explicit Query(sqlite3_stmt* statement, const Args&... args) : statement_(statement) {
        int index = 0;
        (bind(++index, args), ...);
    }
    Query(const Query&) = delete;
    ~Query() {
        sqlite3_reset(statement_);
        sqlite3_clear_bindings(statement_);
    }

    /// Moves to the next row. False at the end, which is also when a write is committed.
    bool next() {
        const int code = sqlite3_step(statement_);
        if (code == SQLITE_ROW) return true;
        if (code != SQLITE_DONE) fail(sqlite3_db_handle(statement_));
        return false;
    }

    std::int64_t integer(int column) const { return sqlite3_column_int64(statement_, column); }
    std::string_view text(int column) const {
        const unsigned char* data = sqlite3_column_text(statement_, column);
        return {reinterpret_cast<const char*>(data), static_cast<std::size_t>(sqlite3_column_bytes(statement_, column))};
    }

private:
    template <class T>
    void bind(int index, const T& value) {
        int code;
        if constexpr (std::is_integral_v<T>) {
            code = sqlite3_bind_int64(statement_, index, value);
        } else {
            const std::string_view text = value;
            // A null pointer would bind NULL instead of an empty string.
            code = sqlite3_bind_text64(statement_, index, text.data() ? text.data() : "", text.size(), SQLITE_STATIC,
                                       SQLITE_UTF8);
        }
        if (code != SQLITE_OK) fail(sqlite3_db_handle(statement_));
    }

    sqlite3_stmt* statement_;
};

constexpr std::string_view pane_columns = "id, workspace_id, title, cwd, status, updated_at";
constexpr std::string_view message_columns = "id, pane_id, role, body, created_at";

void append_pane(std::string& out, const Query& row) {
    json::append(out, R"({"id":)", row.text(0));
    json::append(out, R"(,"workspace_id":)", row.text(1));
    json::append(out, R"(,"title":)", row.text(2));
    json::append(out, R"(,"cwd":)", row.text(3));
    json::append(out, R"(,"status":)", row.text(4));
    json::append(out, R"(,"updated_at":)", row.integer(5));
    out += '}';
}

void append_message(std::string& out, const Query& row) {
    json::append(out, R"({"id":)", row.integer(0));
    json::append(out, R"(,"pane_id":)", row.text(1));
    json::append(out, R"(,"role":)", row.text(2));
    json::append(out, R"(,"body":)", row.text(3));
    json::append(out, R"(,"created_at":)", row.integer(4));
    out += '}';
}

template <class AppendRow>
std::string array_of(Query& query, AppendRow append_row) {
    std::string out = "[";
    while (query.next()) {
        if (out.size() > 1) out += ',';
        append_row(out, query);
    }
    out += ']';
    return out;
}

std::int64_t now_ms() {
    using namespace std::chrono;
    return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

}  // namespace

void Store::CloseDb::operator()(sqlite3* db) const { sqlite3_close(db); }
void Store::FinalizeStatement::operator()(sqlite3_stmt* statement) const { sqlite3_finalize(statement); }

Store::Store(const std::string& path) {
    // Only the event loop thread uses this connection, so SQLite needs no lock around it.
    constexpr int flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOMUTEX;
    sqlite3* db = nullptr;
    const int code = sqlite3_open_v2(path.c_str(), &db, flags, nullptr);
    db_.reset(db);
    if (code != SQLITE_OK) fail(db);
    sqlite3_busy_timeout(db, 5000);
    execute(setup);

    const std::string pane(pane_columns), message(message_columns);
    panes_ = prepare("SELECT " + pane + " FROM panes ORDER BY updated_at DESC, rowid DESC");
    pane_exists_ = prepare("SELECT 1 FROM panes WHERE id = ?");
    create_pane_ = prepare("INSERT INTO panes (id, workspace_id, title, cwd, updated_at) VALUES (?, ?, ?, ?, ?) RETURNING " + pane);
    rename_pane_ = prepare("UPDATE panes SET title = ?, updated_at = ? WHERE id = ? RETURNING updated_at");
    add_message_ = prepare(
        "INSERT INTO messages (pane_id, role, body, created_at) SELECT id, ?, ?, ? FROM panes WHERE id = ? RETURNING " + message);
    messages_ = prepare("SELECT * FROM (SELECT " + message + " FROM messages WHERE pane_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id");
}

void Store::execute(const char* sql) {
    if (sqlite3_exec(db_.get(), sql, nullptr, nullptr, nullptr) != SQLITE_OK) fail(db_.get());
}

Store::Statement Store::prepare(std::string_view sql) {
    sqlite3_stmt* statement = nullptr;
    if (sqlite3_prepare_v3(db_.get(), sql.data(), static_cast<int>(sql.size()), SQLITE_PREPARE_PERSISTENT, &statement,
                           nullptr) != SQLITE_OK) {
        fail(db_.get());
    }
    return Statement(statement);
}

std::string Store::panes() {
    Query query(panes_.get());
    return array_of(query, append_pane);
}

bool Store::pane_exists(std::string_view id) {
    Query query(pane_exists_.get(), id);
    return query.next();
}

std::optional<std::string> Store::create_pane(const NewPane& pane) {
    if (pane_exists(pane.id)) return std::nullopt;
    Query query(create_pane_.get(), pane.id, pane.workspace_id, pane.title, pane.cwd, now_ms());
    std::string json;
    while (query.next()) append_pane(json, query);
    return json;
}

std::optional<std::int64_t> Store::rename_pane(std::string_view id, std::string_view title) {
    Query query(rename_pane_.get(), title, now_ms(), id);
    std::optional<std::int64_t> updated_at;
    while (query.next()) updated_at = query.integer(0);
    return updated_at;
}

std::optional<StoredMessage> Store::add_message(std::string_view pane_id, std::string_view role, std::string_view body) {
    Query query(add_message_.get(), role, body, now_ms(), pane_id);
    std::optional<StoredMessage> message;
    while (query.next()) {
        message.emplace(query.integer(0), std::string());
        append_message(message->json, query);
    }
    return message;
}

std::string Store::messages(std::string_view pane_id, std::int64_t limit) {
    Query query(messages_.get(), pane_id, limit);
    return array_of(query, append_message);
}

}  // namespace bridge
