#include "exec.hpp"

#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/wait.h>
#include <unistd.h>

#include <algorithm>
#include <charconv>
#include <chrono>
#include <cstdlib>
#include <format>
#include <string_view>
#include <utility>

#include "fd.hpp"
#include "http.hpp"

namespace bridge {
namespace {

using Clock = std::chrono::steady_clock;

constexpr auto time_limit = std::chrono::seconds(10);
constexpr std::size_t max_echo_bytes = 8 * 1024;
constexpr std::int64_t max_seq_lines = 10'000;
constexpr std::int64_t max_seq_value = 1'000'000;

std::int64_t seq_number(std::string_view text) {
    const HttpError error(400, std::format("seq takes whole numbers up to {}", max_seq_value));
    if (text.starts_with('+')) {
        text.remove_prefix(1);
        if (text.starts_with('-')) throw error;
    }
    std::int64_t value = 0;
    const char* end = text.data() + text.size();
    const auto parsed = std::from_chars(text.data(), end, value);
    if (parsed.ec != std::errc() || parsed.ptr != end || std::abs(value) > max_seq_value) throw error;
    return value;
}

void check_seq(const std::vector<std::string>& args) {
    if (args.empty() || args.size() > 3) throw HttpError(400, "seq takes 1 to 3 arguments");
    std::vector<std::int64_t> numbers;
    for (const std::string& arg : args) numbers.push_back(seq_number(arg));
    const std::int64_t first = numbers.size() > 1 ? numbers.front() : 1;
    const std::int64_t step = numbers.size() == 3 ? numbers[1] : 1;
    if (step == 0) throw HttpError(400, "seq step must not be 0");
    if (std::abs(numbers.back() - first) / std::abs(step) + 1 > max_seq_lines) {
        throw HttpError(400, std::format("seq is limited to {} lines", max_seq_lines));
    }
}

void check_echo(const std::vector<std::string>& args) {
    std::size_t bytes = 0;
    for (const std::string& arg : args) {
        if (arg.contains('\0')) throw HttpError(400, "arguments must not contain NUL");
        bytes += arg.size() + 1;
    }
    if (bytes > max_echo_bytes) throw HttpError(400, std::format("echo is limited to {} bytes", max_echo_bytes));
}

struct Child {
    pid_t pid;
    Fd output;
};

Child spawn(const Command& command) {
    // Everything that allocates happens before the fork: the child may only make plain system calls.
    std::vector<char*> argv{const_cast<char*>(command.program.c_str())};
    for (const std::string& arg : command.args) argv.push_back(const_cast<char*>(arg.c_str()));
    argv.push_back(nullptr);
    char* no_environment[] = {nullptr};

    int ends[2];
    check(::pipe(ends), "pipe");
    Fd read_end(ends[0]), write_end(ends[1]);
    set_close_on_exec(ends[0]);
    set_close_on_exec(ends[1]);
    Fd null(check(::open("/dev/null", O_RDWR | O_CLOEXEC), "/dev/null"));

    const pid_t pid = check(::fork(), "fork");
    if (pid == 0) {
        ::dup2(null.get(), STDIN_FILENO);
        ::dup2(write_end.get(), STDOUT_FILENO);
        ::dup2(null.get(), STDERR_FILENO);
        // The bridge ignores these, and ignored signals stay ignored across exec.
        for (const int signal : {SIGINT, SIGTERM, SIGPIPE}) ::signal(signal, SIG_DFL);
        ::execve(argv[0], argv.data(), no_environment);
        ::_exit(127);
    }
    return {pid, std::move(read_end)};
}

/// Waits for more output. False once the time limit has passed.
bool wait_readable(int fd, Clock::time_point deadline) {
    while (true) {
        const auto left = std::chrono::ceil<std::chrono::milliseconds>(deadline - Clock::now()).count();
        if (left <= 0) return false;
        pollfd entry{fd, POLLIN, 0};
        const int ready = ::poll(&entry, 1, static_cast<int>(left));
        if (ready > 0) return true;
        if (ready < 0 && errno != EINTR) return false;
    }
}

/// Moves the complete lines out of `text`, leaving the unfinished rest.
std::vector<std::string> take_lines(std::string& text) {
    std::vector<std::string> lines;
    std::size_t start = 0;
    for (std::size_t end; (end = text.find('\n', start)) != std::string::npos; start = end + 1) {
        lines.push_back(text.substr(start, end - start));
    }
    text.erase(0, start);
    return lines;
}

void follow(const Child& child, std::uint64_t exec_id, const std::function<void(ExecUpdate)>& report) {
    const auto deadline = Clock::now() + time_limit;
    ExecUpdate last{.exec_id = exec_id, .lines = {}, .finished = true};
    std::string rest;
    std::vector<char> buffer(64 * 1024);
    bool in_time = true;
    while ((in_time = wait_readable(child.output.get(), deadline))) {
        const ssize_t count = ::read(child.output.get(), buffer.data(), buffer.size());
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) break;
        last.bytes += count;
        rest.append(buffer.data(), static_cast<std::size_t>(count));
        if (auto lines = take_lines(rest); !lines.empty()) report({.exec_id = exec_id, .lines = std::move(lines)});
    }
    if (!in_time) ::kill(child.pid, SIGKILL);

    int status = 0;
    while (::waitpid(child.pid, &status, 0) < 0 && errno == EINTR) {
    }
    if (!rest.empty()) last.lines.push_back(std::move(rest));
    if (!in_time) {
        last.status = 504;
        last.error = "command timed out";
    } else if (!WIFEXITED(status) || WEXITSTATUS(status) != 0) {
        last.status = 500;
        last.error = "command failed";
    }
    report(std::move(last));
}

}  // namespace

Command allowed_command(const std::string& name, std::vector<std::string> args) {
    if (name == "echo") {
        check_echo(args);
        return {"/bin/echo", std::move(args)};
    }
    if (name == "seq") {
        check_seq(args);
        return {"/usr/bin/seq", std::move(args)};
    }
    throw HttpError(400, "command not allowed (use echo or seq)");
}

std::thread start_command(const Command& command, std::uint64_t exec_id, std::function<void(ExecUpdate)> report) {
    return std::thread([child = spawn(command), exec_id, report = std::move(report)] { follow(child, exec_id, report); });
}

}  // namespace bridge
