// SQLite persistence for panes and messages. Rows are returned as JSON, written straight from
// SQLite's own buffers.
#pragma once

#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <string_view>

struct sqlite3;
struct sqlite3_stmt;

namespace bridge {

struct NewPane {
    std::string_view id, workspace_id, title, cwd;
};

struct StoredMessage {
    std::int64_t id;
    std::string json;
};

class Store {
public:
    /// Opens or creates the database file in WAL mode.
    explicit Store(const std::string& path);

    /// A JSON array of all panes, most recently updated first.
    std::string panes();
    bool pane_exists(std::string_view id);
    /// The new pane, or nothing when the id is already taken.
    std::optional<std::string> create_pane(const NewPane& pane);
    /// The time of the change, or nothing when the pane does not exist.
    std::optional<std::int64_t> rename_pane(std::string_view id, std::string_view title);
    /// The new message, or nothing when the pane does not exist.
    std::optional<StoredMessage> add_message(std::string_view pane_id, std::string_view role, std::string_view body);
    /// A JSON array of the newest `limit` messages of a pane, oldest first.
    std::string messages(std::string_view pane_id, std::int64_t limit);

private:
    struct CloseDb {
        void operator()(sqlite3* db) const;
    };
    struct FinalizeStatement {
        void operator()(sqlite3_stmt* statement) const;
    };
    using Statement = std::unique_ptr<sqlite3_stmt, FinalizeStatement>;

    void execute(const char* sql);
    Statement prepare(std::string_view sql);

    // Declared first, so it is closed after the statements are gone.
    std::unique_ptr<sqlite3, CloseDb> db_;
    Statement panes_, pane_exists_, create_pane_, rename_pane_, add_message_, messages_;
};

}  // namespace bridge
