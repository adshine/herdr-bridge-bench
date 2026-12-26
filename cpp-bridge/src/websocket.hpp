// WebSocket frames (RFC 6455).
#pragma once

#include <cstdint>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>

namespace bridge::ws {

enum class Opcode : std::uint8_t { continuation = 0, text = 1, binary = 2, close = 8, ping = 9, pong = 10 };

enum class CloseCode : std::uint16_t { going_away = 1001, protocol = 1002, bad_text = 1007, too_big = 1009 };

/// The client broke the protocol; it is told why and disconnected.
struct ProtocolError : std::runtime_error {
    explicit ProtocolError(CloseCode code) : std::runtime_error("websocket protocol error"), code(code) {}
    CloseCode code;
};

/// Appends one final, unmasked server frame.
void append_frame(std::string& out, Opcode opcode, std::string_view payload);
void append_close(std::string& out, CloseCode code);

struct Message {
    Opcode opcode;
    std::string payload;
};

/// Turns client bytes into complete messages, joining fragments.
class Decoder {
public:
    /// Removes the next message from the front of `input`, or returns nothing when more bytes are
    /// needed. Throws `ProtocolError`.
    std::optional<Message> next(std::string& input);

private:
    std::optional<Message> partial_;
};

}  // namespace bridge::ws
