#include "api.hpp"

#include <algorithm>
#include <charconv>
#include <utility>

#include "json.hpp"
#include "text.hpp"

// Set by build.sh, so a benchmark can tell which compiler's binary answered.
#ifndef BRIDGE_ENGINE
#define BRIDGE_ENGINE "cpp"
#endif

namespace bridge {

std::int64_t bench_marker() {
    return 1; // BENCH_MARKER
}

namespace {

constexpr std::int64_t default_limit = 50;
constexpr std::int64_t max_limit = 1'000;

/// Takes the same time wherever the first difference is.
bool same_secret(std::string_view a, std::string_view b) {
    if (a.size() != b.size()) return false;
    unsigned char difference = 0;
    for (std::size_t i = 0; i < a.size(); i++) difference |= static_cast<unsigned char>(a[i] ^ b[i]);
    return difference == 0;
}

std::string_view bearer_token(std::string_view header) {
    constexpr std::string_view scheme = "bearer ";
    if (!same_ignoring_case(header.substr(0, scheme.size()), scheme)) return {};
    return trim(header.substr(scheme.size()));
}

json::Value read_object(const Request& request) {
    json::Value body;
    try {
        body = json::parse(request.body);
    } catch (const json::Error&) {
        throw HttpError(400, "invalid JSON body");
    }
    if (!body.as<json::Object>()) throw HttpError(400, "expected a JSON object");
    return body;
}

const std::string& require_string(const json::Value& body, const std::string& name) {
    const std::string* text = body.find_string(name);
    if (!text) throw HttpError(400, name + " must be a string");
    return *text;
}

std::int64_t message_limit(const Request& request) {
    const auto text = request.parameter("limit");
    if (!text) return default_limit;
    if (text->empty() || !std::ranges::all_of(*text, [](char c) { return c >= '0' && c <= '9'; })) {
        throw HttpError(400, "limit must be a whole number");
    }
    std::int64_t limit = max_limit;
    // A number too large to read leaves the maximum in place.
    std::from_chars(text->data(), text->data() + text->size(), limit);
    return std::min(limit, max_limit);
}

Command read_command(const Request& request) {
    const json::Value body = read_object(request);
    const std::string* name = body.find_string("cmd");
    const json::Value* list = body.find("args");
    const HttpError error(400, R"(expected {"cmd":"...","args":["..."]})");
    if (!name || (list && !list->as<json::Array>())) throw error;
    std::vector<std::string> args;
    if (list) {
        for (const json::Value& item : *list->as<json::Array>()) {
            const std::string* text = item.as<std::string>();
            if (!text) throw error;
            args.push_back(*text);
        }
    }
    return allowed_command(*name, std::move(args));
}

HttpError pane_not_found() { return {404, "pane not found"}; }

void require_method(const Request& request, std::string_view method) {
    if (request.method != method) throw HttpError(405, "method not allowed");
}

}  // namespace

Api::Api(Store& store, std::string token, std::function<void(std::string_view)> publish)
    : store_(store), token_(std::move(token)), publish_(std::move(publish)) {}

Api::Result Api::handle(const Request& request) {
    std::string_view path = request.path;
    if (path == "/health") {
        require_method(request, "GET");
        return {.response = health(), .command = {}};
    }
    if (!path.starts_with("/v1/")) throw HttpError(404, "no such route");
    if (!same_secret(bearer_token(request.header("authorization")), token_)) throw HttpError(401, "unauthorized");

    if (path == "/v1/panes") {
        if (request.method == "GET") return {.response = list_panes(), .command = {}};
        require_method(request, "POST");
        return {.response = create_pane(request), .command = {}};
    }
    if (path == "/v1/exec") {
        require_method(request, "POST");
        return {.response = {}, .command = read_command(request)};
    }

    constexpr std::string_view prefix = "/v1/panes/";
    if (path.starts_with(prefix)) {
        path.remove_prefix(prefix.size());
        const auto slash = path.find('/');
        const std::string_view action = slash == std::string_view::npos ? "" : path.substr(slash);
        if (slash != 0 && (action == "/rename" || action == "/messages")) {
            const auto id = percent_decode(path.substr(0, slash), false);
            if (!id) throw HttpError(400, "bad pane id");
            if (action == "/messages" && request.method == "GET") return {.response = list_messages(request, *id), .command = {}};
            require_method(request, "POST");
            return {.response = action == "/rename" ? rename_pane(request, *id) : add_message(request, *id), .command = {}};
        }
    }
    throw HttpError(404, "no such route");
}

void Api::check_upgrade(const Request& request) const {
    const auto token = request.parameter("token");
    const auto decoded = token ? percent_decode(*token, true) : std::nullopt;
    if (!decoded || !same_secret(*decoded, token_)) throw HttpError(401, "unauthorized");
    if (request.method != "GET" || !same_ignoring_case(request.header("upgrade"), "websocket") ||
        request.header("sec-websocket-version") != "13") {
        throw HttpError(426, "expected a WebSocket upgrade");
    }
    if (request.header("sec-websocket-key").empty()) throw HttpError(400, "missing Sec-WebSocket-Key");
}

Response Api::health() const {
    using namespace std::chrono;
    std::string body;
    json::append(body, R"({"ok":true,"engine":)", std::string_view(BRIDGE_ENGINE));
    json::append(body, R"(,"uptime_ms":)", duration_cast<milliseconds>(steady_clock::now() - started_).count());
    body += '}';
    return {200, std::move(body)};
}

Response Api::list_panes() { return {200, R"({"ok":true,"panes":)" + store_.panes() + '}'}; }

Response Api::create_pane(const Request& request) {
    const json::Value body = read_object(request);
    const NewPane pane{require_string(body, "id"), require_string(body, "workspace_id"), require_string(body, "title"),
                       require_string(body, "cwd")};
    if (pane.id.find_first_not_of(" \t\r\n") == std::string_view::npos) throw HttpError(400, "id must not be empty");
    const auto created = store_.create_pane(pane);
    if (!created) throw HttpError(409, "pane already exists");
    publish_(R"({"type":"pane_created","pane":)" + *created + '}');
    return {201, R"({"ok":true,"pane":)" + *created + '}'};
}

Response Api::rename_pane(const Request& request, const std::string& id) {
    const json::Value body = read_object(request);
    const std::string& title = require_string(body, "title");
    const auto updated_at = store_.rename_pane(id, title);
    if (!updated_at) throw pane_not_found();

    std::string fields;
    json::append(fields, R"("paneId":)", id);
    json::append(fields, R"(,"title":)", title);
    std::string event = R"({"type":"pane_renamed",)" + fields;
    json::append(event, R"(,"updatedAt":)", *updated_at);
    publish_(event + '}');
    return {200, R"({"ok":true,)" + fields + '}'};
}

Response Api::add_message(const Request& request, const std::string& id) {
    const json::Value body = read_object(request);
    const std::string* role = body.find_string("role");
    if (!role || (*role != "user" && *role != "agent")) throw HttpError(400, "role must be user or agent");
    const auto message = store_.add_message(id, *role, require_string(body, "body"));
    if (!message) throw pane_not_found();

    std::string event;
    json::append(event, R"({"type":"pane_message","paneId":)", id);
    publish_(event + R"(,"message":)" + message->json + '}');
    std::string reply;
    json::append(reply, R"({"ok":true,"messageId":)", message->id);
    return {201, reply + '}'};
}

Response Api::list_messages(const Request& request, const std::string& id) {
    const std::int64_t limit = message_limit(request);
    if (!store_.pane_exists(id)) throw pane_not_found();
    return {200, R"({"ok":true,"messages":)" + store_.messages(id, limit) + '}'};
}

}  // namespace bridge
