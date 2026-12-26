// One event loop for every HTTP connection and WebSocket client.
#pragma once

#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_map>
#include <vector>

#include "api.hpp"
#include "exec.hpp"
#include "fd.hpp"
#include "store.hpp"

namespace bridge {

class Server {
public:
    /// Listens on 127.0.0.1. Port 0 picks a free one.
    Server(Store& store, std::string token, std::uint16_t port);
    ~Server();

    std::uint16_t port() const;
    /// Serves until SIGINT or SIGTERM.
    void run();

private:
    struct Connection;
    struct Job;

    void watch(int ident, int filter, int flags, Connection* connection = nullptr, unsigned fflags = 0, long data = 0);
    void accept_all();
    void on_readable(Connection& connection);
    void on_writable(Connection& connection);

    void serve_http(Connection& connection);
    void serve_request(Connection& connection, const Request& request);
    void upgrade(Connection& connection, const Request& request);
    void serve_websocket(Connection& connection);

    void start_job(Connection& connection, const Command& command, bool keep_alive);
    void report(ExecUpdate update);
    void handle_reports();

    void publish(std::string_view event);
    void flush_events();
    void send(Connection& connection, std::string_view extra = {});
    void close_after_sending(Connection& connection);
    void update_interest(Connection& connection);
    void remove_closed();

    Fd queue_, listener_;
    Api api_;
    std::vector<std::unique_ptr<Connection>> connections_;
    std::size_t subscribers_ = 0;
    /// Frames published since the last flush. Events from one round share a single write.
    std::string events_;
    std::string read_buffer_;
    std::unordered_map<std::uint64_t, Job> jobs_;
    std::uint64_t next_job_ = 1;
    std::uint64_t next_connection_ = 1;
    std::mutex reports_mutex_;
    std::vector<ExecUpdate> reports_;
};

}  // namespace bridge
