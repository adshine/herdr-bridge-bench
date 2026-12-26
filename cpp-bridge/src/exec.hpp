// `/v1/exec`: runs an allowlisted program and streams its output lines.
#pragma once

#include <cstdint>
#include <functional>
#include <string>
#include <thread>
#include <vector>

namespace bridge {

struct Command {
    /// An absolute path. No shell is involved, so arguments are never interpreted.
    std::string program;
    std::vector<std::string> args;
};

/// Checks a request against the allowlist. Throws a 400 `HttpError` when it is not allowed.
Command allowed_command(const std::string& name, std::vector<std::string> args);

/// News from a running program. The last update of a run has `finished` set.
struct ExecUpdate {
    std::uint64_t exec_id;
    std::vector<std::string> lines;
    bool finished = false;
    std::int64_t bytes = 0;
    /// With `finished`: 200, or the status and reason of the failure.
    int status = 200;
    std::string error;
};

/// Starts the program and returns the thread that reads its output. `report` is called on that
/// thread. Only one thread may call this, so no other child can inherit the pipe.
std::thread start_command(const Command& command, std::uint64_t exec_id, std::function<void(ExecUpdate)> report);

}  // namespace bridge
