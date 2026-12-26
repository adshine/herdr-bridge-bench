#include "http.hpp"

#include <algorithm>
#include <charconv>
#include <chrono>
#include <cstdint>
#include <format>
#include <iterator>
#include <tuple>

#include "json.hpp"
#include "text.hpp"

namespace bridge {
namespace {

constexpr std::size_t max_head = 64 * 1024;
constexpr std::size_t max_body = 2 * 1024 * 1024;

std::string_view reason(int status) {
    switch (status) {
        case 200: return "OK";
        case 201: return "Created";
        case 400: return "Bad Request";
        case 401: return "Unauthorized";
        case 404: return "Not Found";
        case 405: return "Method Not Allowed";
        case 409: return "Conflict";
        case 411: return "Length Required";
        case 413: return "Content Too Large";
        case 426: return "Upgrade Required";
        case 431: return "Request Header Fields Too Large";
        case 504: return "Gateway Timeout";
        case 505: return "HTTP Version Not Supported";
        default: return "Internal Server Error";
    }
}

/// Splits `text` at the first `separator`; the second part is empty when there is none.
std::pair<std::string_view, std::string_view> split_once(std::string_view text, char separator) {
    const auto at = text.find(separator);
    if (at == std::string_view::npos) return {text, {}};
    return {text.substr(0, at), text.substr(at + 1)};
}

std::size_t content_length(const Request& request) {
    // Without this check a chunked body would be read as the next request.
    if (!request.header("transfer-encoding").empty()) throw HttpError(411, "send a Content-Length");
    std::optional<std::string_view> text;
    for (const auto& [name, value] : request.headers) {
        if (!same_ignoring_case(name, "content-length")) continue;
        if (text && *text != value) throw HttpError(400, "conflicting Content-Length");
        text = value;
    }
    if (!text) return 0;
    if (text->empty() || !std::ranges::all_of(*text, [](char c) { return c >= '0' && c <= '9'; })) {
        throw HttpError(400, "bad Content-Length");
    }
    std::uint64_t length = 0;
    const auto parsed = std::from_chars(text->data(), text->data() + text->size(), length);
    if (parsed.ec != std::errc() || length > max_body) throw HttpError(413, "body too large");
    return length;
}

/// The current time for the Date header, formatted at most once per second.
std::string_view http_date() {
    using namespace std::chrono;
    static sys_seconds last{};
    static std::string text;
    const auto now = floor<seconds>(system_clock::now());
    if (now != last) {
        text = std::format("{:%a, %d %b %Y %H:%M:%S} GMT", now);
        last = now;
    }
    return text;
}

}  // namespace

std::string_view Request::header(std::string_view name) const {
    for (const auto& [key, value] : headers) {
        if (same_ignoring_case(key, name)) return value;
    }
    return {};
}

std::optional<std::string_view> Request::parameter(std::string_view name) const {
    for (std::string_view rest = query; !rest.empty();) {
        const auto [pair, tail] = split_once(rest, '&');
        const auto [key, value] = split_once(pair, '=');
        if (key == name) return value;
        rest = tail;
    }
    return std::nullopt;
}

ParseResult parse_request(std::string_view input) {
    const auto end = input.substr(0, max_head).find("\r\n\r\n");
    if (end == std::string_view::npos) {
        if (input.size() >= max_head) throw HttpError(431, "request head too large");
        return {};
    }
    // Every line of the head now ends with CRLF.
    std::string_view head = input.substr(0, end + 2);
    const auto next_line = [&head] {
        const auto at = head.find("\r\n");
        const std::string_view line = head.substr(0, at);
        head.remove_prefix(at + 2);
        return line;
    };

    Request request;
    const auto [method, target_and_version] = split_once(next_line(), ' ');
    const auto [target, version] = split_once(target_and_version, ' ');
    if (method.empty() || !target.starts_with('/')) throw HttpError(400, "bad request line");
    if (version != "HTTP/1.1" && version != "HTTP/1.0") throw HttpError(505, "use HTTP/1.1");
    request.method = method;
    std::tie(request.path, request.query) = split_once(target, '?');

    while (!head.empty()) {
        const std::string_view line = next_line();
        const auto colon = line.find(':');
        if (colon == std::string_view::npos || colon == 0 || line.substr(0, colon).find_first_of(" \t") != std::string_view::npos) {
            throw HttpError(400, "bad header");
        }
        request.headers.emplace_back(line.substr(0, colon), trim(line.substr(colon + 1)));
    }
    const std::string_view connection = request.header("connection");
    request.keep_alive = version == "HTTP/1.1" ? !same_ignoring_case(connection, "close")
                                               : same_ignoring_case(connection, "keep-alive");

    const std::size_t body_at = end + 4;
    const std::size_t length = content_length(request);
    if (input.size() - body_at < length) {
        return {.request = std::nullopt, .wants_continue = same_ignoring_case(request.header("expect"), "100-continue")};
    }
    request.body = input.substr(body_at, length);
    request.size = body_at + length;
    return {.request = std::move(request)};
}

void append_response(std::string& out, const Response& response, bool keep_alive) {
    std::format_to(std::back_inserter(out),
                   "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nDate: {}\r\n{}\r\n",
                   response.status, reason(response.status), response.body.size(), http_date(),
                   keep_alive ? "" : "Connection: close\r\n");
    out += response.body;
}

Response error_response(int status, std::string_view message) {
    std::string body;
    json::append(body, R"({"ok":false,"error":)", message);
    body += '}';
    return {status, std::move(body)};
}

}  // namespace bridge
