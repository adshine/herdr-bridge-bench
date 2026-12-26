#include "websocket.hpp"

#include <cstddef>
#include <utility>

#include "text.hpp"

namespace bridge::ws {
namespace {

/// Clients only send pings, so anything large is a mistake.
constexpr std::uint64_t max_client_message = 64 * 1024;

void append_big_endian(std::string& out, std::uint64_t value, int bytes) {
    for (int shift = (bytes - 1) * 8; shift >= 0; shift -= 8) out += static_cast<char>(value >> shift);
}

struct Frame {
    bool final;
    Opcode opcode;
    std::string payload;
    std::size_t size;
};

std::optional<Frame> decode_frame(std::string_view in) {
    const auto byte = [in](std::size_t i) { return static_cast<std::uint8_t>(in[i]); };
    if (in.size() < 2) return std::nullopt;
    const bool reserved_bits = (byte(0) & 0x70) != 0;
    const bool masked = (byte(1) & 0x80) != 0;
    if (reserved_bits || !masked) throw ProtocolError(CloseCode::protocol);

    std::uint64_t length = byte(1) & 0x7F;
    const std::size_t extended = length == 126 ? 2 : length == 127 ? 8 : 0;
    const std::size_t payload_at = 2 + extended + 4;
    if (in.size() < payload_at) return std::nullopt;
    if (extended) {
        length = 0;
        for (std::size_t i = 0; i < extended; i++) length = length << 8 | byte(2 + i);
    }
    const bool final = (byte(0) & 0x80) != 0;
    const auto opcode = static_cast<Opcode>(byte(0) & 0x0F);
    const bool control = opcode >= Opcode::close;
    if (control && (!final || length > 125)) throw ProtocolError(CloseCode::protocol);
    if (length > max_client_message) throw ProtocolError(CloseCode::too_big);
    if (in.size() - payload_at < length) return std::nullopt;

    std::string payload(in.substr(payload_at, length));
    for (std::size_t i = 0; i < payload.size(); i++) payload[i] ^= in[payload_at - 4 + i % 4];
    return Frame{final, opcode, std::move(payload), payload_at + static_cast<std::size_t>(length)};
}

}  // namespace

void append_frame(std::string& out, Opcode opcode, std::string_view payload) {
    out += static_cast<char>(0x80 | std::to_underlying(opcode));
    if (payload.size() < 126) {
        out += static_cast<char>(payload.size());
    } else if (payload.size() < 65536) {
        out += static_cast<char>(126);
        append_big_endian(out, payload.size(), 2);
    } else {
        out += static_cast<char>(127);
        append_big_endian(out, payload.size(), 8);
    }
    out += payload;
}

void append_close(std::string& out, CloseCode code) {
    std::string payload;
    append_big_endian(payload, std::to_underlying(code), 2);
    append_frame(out, Opcode::close, payload);
}

std::optional<Message> Decoder::next(std::string& input) {
    while (auto frame = decode_frame(input)) {
        input.erase(0, frame->size);
        switch (frame->opcode) {
            case Opcode::close:
            case Opcode::ping:
            case Opcode::pong: return Message{frame->opcode, std::move(frame->payload)};
            case Opcode::text:
            case Opcode::binary:
                if (partial_) throw ProtocolError(CloseCode::protocol);
                partial_.emplace(frame->opcode, std::move(frame->payload));
                break;
            case Opcode::continuation:
                if (!partial_) throw ProtocolError(CloseCode::protocol);
                partial_->payload += frame->payload;
                break;
            default: throw ProtocolError(CloseCode::protocol);
        }
        if (partial_->payload.size() > max_client_message) throw ProtocolError(CloseCode::too_big);
        if (!frame->final) continue;
        Message message = *std::exchange(partial_, std::nullopt);
        if (message.opcode == Opcode::text && !is_valid_utf8(message.payload)) throw ProtocolError(CloseCode::bad_text);
        return message;
    }
    return std::nullopt;
}

}  // namespace bridge::ws
