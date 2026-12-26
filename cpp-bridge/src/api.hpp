// The REST routes. Knows nothing about sockets.
#pragma once

#include <chrono>
#include <cstdint>
#include <functional>
#include <optional>
#include <string>
#include <string_view>

#include "exec.hpp"
#include "http.hpp"
#include "store.hpp"

namespace bridge {

/// Marker for the one-line edit benchmark: the harness changes the number it returns.
std::int64_t bench_marker();

class Api {
public:
    /// `publish` sends one JSON event to every live client.
    Api(Store& store, std::string token, std::function<void(std::string_view)> publish);

    /// Answers a request, or returns the command to run when the answer depends on one.
    struct Result {
        std::optional<Response> response;
        std::optional<Command> command;
    };
    Result handle(const Request& request);

    /// Checks a request for `/ws`. Throws `HttpError` when it must be refused.
    void check_upgrade(const Request& request) const;

private:
    Response health() const;
    Response list_panes();
    Response create_pane(const Request& request);
    Response rename_pane(const Request& request, const std::string& id);
    Response add_message(const Request& request, const std::string& id);
    Response list_messages(const Request& request, const std::string& id);

    Store& store_;
    std::string token_;
    std::function<void(std::string_view)> publish_;
    std::chrono::steady_clock::time_point started_ = std::chrono::steady_clock::now();
};

}  // namespace bridge
