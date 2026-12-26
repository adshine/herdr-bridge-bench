// JSON reading (RFC 8259, strict) and writing.
#pragma once

#include <cstdint>
#include <stdexcept>
#include <string>
#include <string_view>
#include <variant>
#include <vector>

namespace bridge::json {

struct Member;
struct Value;
using Array = std::vector<Value>;
using Object = std::vector<Member>;

/// Kept as the client wrote it, so a number can be echoed without rounding.
struct Number {
    std::string text;
};

struct Value {
    std::variant<std::monostate, bool, Number, std::string, Array, Object> data;

    template <class T>
    const T* as() const {
        return std::get_if<T>(&data);
    }
    /// The member called `name`, or null when there is none or this is not an object.
    const Value* find(std::string_view name) const;
    /// The text of the string member called `name`, or null.
    const std::string* find_string(std::string_view name) const;
};

struct Member {
    std::string name;
    Value value;
};

struct Error : std::runtime_error {
    using std::runtime_error::runtime_error;
};

/// Parses one complete document, or throws `Error`.
Value parse(std::string_view text);

/// Appends `text` as a quoted JSON string. The text must be UTF-8.
void append_string(std::string& out, std::string_view text);

/// Appends `prefix` as it is, then `value` as a JSON string or integer.
void append(std::string& out, std::string_view prefix, std::string_view value);
void append(std::string& out, std::string_view prefix, std::int64_t value);

}  // namespace bridge::json
