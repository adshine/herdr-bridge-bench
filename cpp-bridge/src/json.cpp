#include "json.hpp"

#include <charconv>
#include <cstddef>
#include <format>
#include <iterator>
#include <utility>

#include "text.hpp"

namespace bridge::json {
namespace {

constexpr int max_depth = 64;

void append_utf8(std::string& out, std::uint32_t code) {
    if (code < 0x80) {
        out += static_cast<char>(code);
        return;
    }
    const int extra = code < 0x800 ? 1 : code < 0x10000 ? 2 : 3;
    out += static_cast<char>((0xFF80 >> extra & 0xFF) | code >> (6 * extra));
    for (int i = extra - 1; i >= 0; i--) out += static_cast<char>(0x80 | (code >> (6 * i) & 0x3F));
}

class Parser {
public:
    explicit Parser(std::string_view text) : text_(text) {}

    Value document() {
        Value value = parse_value(0);
        skip_space();
        if (at_ != text_.size()) fail();
        return value;
    }

private:
    [[noreturn]] void fail() const { throw Error(std::format("invalid JSON at byte {}", at_)); }

    char peek() const { return at_ < text_.size() ? text_[at_] : '\0'; }

    bool take(char c) {
        if (at_ == text_.size() || text_[at_] != c) return false;
        at_++;
        return true;
    }

    void expect(char c) {
        if (!take(c)) fail();
    }

    void skip_space() {
        while (at_ < text_.size() && std::string_view(" \t\r\n").contains(text_[at_])) at_++;
    }

    Value literal(std::string_view word, Value value) {
        if (!text_.substr(at_).starts_with(word)) fail();
        at_ += word.size();
        return value;
    }

    Value parse_value(int depth) {
        if (depth > max_depth) fail();
        skip_space();
        switch (peek()) {
            case '{': return {parse_object(depth)};
            case '[': return {parse_array(depth)};
            case '"': return {parse_string()};
            case 't': return literal("true", {true});
            case 'f': return literal("false", {false});
            case 'n': return literal("null", {});
            default: return {parse_number()};
        }
    }

    Object parse_object(int depth) {
        Object object;
        expect('{');
        skip_space();
        if (take('}')) return object;
        do {
            skip_space();
            std::string name = parse_string();
            skip_space();
            expect(':');
            object.push_back({std::move(name), parse_value(depth + 1)});
            skip_space();
        } while (take(','));
        expect('}');
        return object;
    }

    Array parse_array(int depth) {
        Array array;
        expect('[');
        skip_space();
        if (take(']')) return array;
        do {
            array.push_back(parse_value(depth + 1));
            skip_space();
        } while (take(','));
        expect(']');
        return array;
    }

    void digits() {
        const std::size_t start = at_;
        while (peek() >= '0' && peek() <= '9') at_++;
        if (at_ == start) fail();
    }

    Number parse_number() {
        const std::size_t start = at_;
        take('-');
        if (!take('0')) digits();
        if (take('.')) digits();
        if (take('e') || take('E')) {
            if (!take('+')) take('-');
            digits();
        }
        return {std::string(text_.substr(start, at_ - start))};
    }

    std::uint32_t hex4() {
        std::uint32_t code = 0;
        const char* first = text_.data() + at_;
        if (text_.size() - at_ < 4 || std::from_chars(first, first + 4, code, 16).ptr != first + 4) fail();
        at_ += 4;
        return code;
    }

    std::uint32_t escaped_code() {
        const std::uint32_t high = hex4();
        if (high < 0xD800 || high > 0xDFFF) return high;
        // Characters past U+FFFF are written as a pair of surrogates.
        if (high > 0xDBFF || !take('\\') || !take('u')) fail();
        const std::uint32_t low = hex4();
        if (low < 0xDC00 || low > 0xDFFF) fail();
        return 0x10000 + ((high - 0xD800) << 10) + (low - 0xDC00);
    }

    std::string parse_string() {
        std::string out;
        expect('"');
        while (true) {
            const std::size_t start = at_;
            while (at_ < text_.size() && text_[at_] != '"' && text_[at_] != '\\' &&
                   static_cast<unsigned char>(text_[at_]) >= 0x20) {
                at_++;
            }
            out.append(text_, start, at_ - start);
            if (take('"')) return out;
            expect('\\');
            const char escape = peek();
            at_++;
            switch (escape) {
                case '"':
                case '\\':
                case '/': out += escape; break;
                case 'b': out += '\b'; break;
                case 'f': out += '\f'; break;
                case 'n': out += '\n'; break;
                case 'r': out += '\r'; break;
                case 't': out += '\t'; break;
                case 'u': append_utf8(out, escaped_code()); break;
                default: fail();
            }
        }
    }

    std::string_view text_;
    std::size_t at_ = 0;
};

}  // namespace

const Value* Value::find(std::string_view name) const {
    const Object* object = as<Object>();
    if (!object) return nullptr;
    // The last one wins when a name is repeated, as in JavaScript.
    for (std::size_t i = object->size(); i-- > 0;) {
        if ((*object)[i].name == name) return &(*object)[i].value;
    }
    return nullptr;
}

const std::string* Value::find_string(std::string_view name) const {
    const Value* value = find(name);
    return value ? value->as<std::string>() : nullptr;
}

Value parse(std::string_view text) {
    if (!is_valid_utf8(text)) throw Error("invalid UTF-8");
    return Parser(text).document();
}

void append_string(std::string& out, std::string_view text) {
    out += '"';
    std::size_t plain = 0;
    for (std::size_t i = 0; i < text.size(); i++) {
        const auto c = static_cast<unsigned char>(text[i]);
        if (c >= 0x20 && c != '"' && c != '\\') continue;
        out.append(text, plain, i - plain);
        plain = i + 1;
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default: std::format_to(std::back_inserter(out), "\\u{:04x}", static_cast<unsigned>(c));
        }
    }
    out.append(text, plain);
    out += '"';
}

void append(std::string& out, std::string_view prefix, std::string_view value) {
    out += prefix;
    append_string(out, value);
}

void append(std::string& out, std::string_view prefix, std::int64_t value) {
    char digits[20];
    out += prefix;
    out.append(digits, std::to_chars(digits, digits + sizeof digits, value).ptr);
}

}  // namespace bridge::json
