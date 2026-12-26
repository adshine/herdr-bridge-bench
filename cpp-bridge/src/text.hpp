// Small text helpers shared by the HTTP and WebSocket code.
#pragma once

#include <optional>
#include <string>
#include <string_view>

namespace bridge {

/// ASCII comparison that ignores case.
bool same_ignoring_case(std::string_view a, std::string_view b);

/// Without leading and trailing spaces and tabs.
std::string_view trim(std::string_view text);

bool is_valid_utf8(std::string_view text);

/// Decodes %XX, or returns nothing when an escape is broken or the result is not UTF-8.
std::optional<std::string> percent_decode(std::string_view text, bool plus_is_space);

/// The value of `Sec-WebSocket-Accept` for a client key (RFC 6455, section 4.2.2).
std::string websocket_accept(std::string_view key);

}  // namespace bridge
