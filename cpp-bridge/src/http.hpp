// HTTP/1.1 requests and responses.
#pragma once

#include <cstddef>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace bridge {

/// A failure with a status the client should see. Anything else becomes a plain 500.
struct HttpError : std::runtime_error {
    HttpError(int status, const std::string& message) : std::runtime_error(message), status(status) {}
    int status;
};

/// One parsed request. The views point into the connection's input buffer.
struct Request {
    std::string_view method, path, query, body;
    std::vector<std::pair<std::string_view, std::string_view>> headers;
    bool keep_alive = true;
    std::size_t size = 0;

    /// The header's value, or an empty text when it is missing.
    std::string_view header(std::string_view name) const;
    /// The raw (still encoded) query parameter, or nothing when it is missing.
    std::optional<std::string_view> parameter(std::string_view name) const;
};

struct Response {
    int status;
    std::string body;
};

struct ParseResult {
    /// Nothing while more bytes are needed.
    std::optional<Request> request;
    /// The client is holding back its body until it is told to go on.
    bool wants_continue = false;
};

/// Reads one request from the start of `input`. Throws `HttpError` for a request that cannot be
/// read; the connection must then be closed, because the next request cannot be found.
ParseResult parse_request(std::string_view input);

void append_response(std::string& out, const Response& response, bool keep_alive);

/// `{"ok":false,"error":message}` with this status.
Response error_response(int status, std::string_view message);

}  // namespace bridge
