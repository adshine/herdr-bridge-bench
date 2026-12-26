// Herdr Pocket core bridge: panes and messages in SQLite, live events over WebSocket.
#include <charconv>
#include <cstdint>
#include <cstdio>
#include <exception>
#include <print>
#include <stdexcept>
#include <string>
#include <string_view>

#include "api.hpp"
#include "server.hpp"
#include "store.hpp"

namespace {

struct Options {
    std::uint16_t port = 18790;
    std::string db = "./bridge.sqlite";
    std::string token = "bench-secret-token";
};

std::uint16_t parse_port(std::string_view text) {
    std::uint16_t port = 0;
    const char* end = text.data() + text.size();
    const auto parsed = std::from_chars(text.data(), end, port);
    if (parsed.ec != std::errc() || parsed.ptr != end) throw std::runtime_error("--port must be 0 to 65535");
    return port;
}

Options parse_options(int argc, char** argv) {
    Options options;
    for (int i = 1; i < argc; i += 2) {
        const std::string_view name = argv[i];
        if (i + 1 == argc) throw std::runtime_error(std::string(name) + " needs a value");
        const std::string_view value = argv[i + 1];
        if (name == "--port") {
            options.port = parse_port(value);
        } else if (name == "--db") {
            options.db = value;
        } else if (name == "--token") {
            options.token = value;
        } else {
            throw std::runtime_error("unknown option " + std::string(name) + " (use --port, --db, --token)");
        }
    }
    if (options.token.empty()) throw std::runtime_error("--token must not be empty");
    return options;
}

}  // namespace

int main(int argc, char** argv) {
    try {
        if (argc == 2 && std::string_view(argv[1]) == "--marker") {
            std::println("{}", bridge::bench_marker());
            return 0;
        }
        const Options options = parse_options(argc, argv);
        bridge::Store store(options.db);
        bridge::Server server(store, options.token, options.port);
        std::println("cpp-bridge listening on http://127.0.0.1:{}", server.port());
        std::fflush(stdout);
        server.run();
        return 0;
    } catch (const std::exception& error) {
        std::println(stderr, "cpp-bridge: {}", error.what());
        return 1;
    }
}
