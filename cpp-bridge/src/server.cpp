#include "server.hpp"

#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <signal.h>
#include <sys/event.h>
#include <sys/socket.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <exception>
#include <print>
#include <utility>

#include "http.hpp"
#include "json.hpp"
#include "text.hpp"
#include "websocket.hpp"

namespace bridge {
namespace {

/// A client that falls this many bytes behind is disconnected.
constexpr std::size_t max_backlog = 16 * 1024 * 1024;
/// How long a closing connection may take to say goodbye.
constexpr long linger_ms = 2'000;

/// The reply to a JSON ping, or nothing for any other text.
std::optional<std::string> pong_for(std::string_view text) {
    try {
        const json::Value message = json::parse(text);
        const std::string* type = message.find_string("type");
        const json::Value* ts = message.find("ts");
        if (type && *type == "ping" && ts && ts->as<json::Number>()) {
            return R"({"type":"pong","ts":)" + ts->as<json::Number>()->text + '}';
        }
    } catch (const json::Error&) {
        // Not JSON: ignored, like any other frame the bridge does not understand.
    }
    return std::nullopt;
}

}  // namespace

struct Server::Connection {
    Fd fd;
    std::uint64_t id;
    std::string in;
    std::string out;
    std::size_t sent = 0;
    ws::Decoder decoder;
    bool websocket = false;
    /// A command is running for this connection; its next request waits.
    bool busy = false;
    bool told_to_continue = false;
    /// The client will send nothing more.
    bool input_ended = false;
    /// Nothing more is read; the connection ends once `out` is sent.
    bool closing = false;
    bool write_closed = false;
    /// Removed at the end of this round, so later events of the round still find it.
    bool closed = false;
    bool watching_read = true;
    bool watching_write = false;
};

struct Server::Job {
    std::uint64_t connection_id;
    bool keep_alive;
    std::int64_t lines;
    std::thread thread;
};

Server::Server(Store& store, std::string token, std::uint16_t port)
    : queue_(check(::kqueue(), "kqueue")),
      listener_(check(::socket(AF_INET, SOCK_STREAM, 0), "socket")),
      api_(store, std::move(token), [this](std::string_view event) { publish(event); }),
      read_buffer_(64 * 1024, '\0') {
    set_close_on_exec(queue_.get());
    set_close_on_exec(listener_.get());
    const int on = 1;
    check(::setsockopt(listener_.get(), SOL_SOCKET, SO_REUSEADDR, &on, sizeof on), "SO_REUSEADDR");
    check(::fcntl(listener_.get(), F_SETFL, O_NONBLOCK), "O_NONBLOCK");
    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_port = htons(port);
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    check(::bind(listener_.get(), reinterpret_cast<const sockaddr*>(&address), sizeof address), "bind");
    check(::listen(listener_.get(), 512), "listen");

    ::signal(SIGPIPE, SIG_IGN);
    // The queue still sees a signal that is otherwise ignored.
    for (const int signal : {SIGINT, SIGTERM}) {
        ::signal(signal, SIG_IGN);
        watch(signal, EVFILT_SIGNAL, EV_ADD);
    }
    watch(0, EVFILT_USER, EV_ADD | EV_CLEAR);
    watch(listener_.get(), EVFILT_READ, EV_ADD);
}

Server::~Server() {
    for (auto& [id, job] : jobs_) job.thread.join();
}

std::uint16_t Server::port() const {
    sockaddr_in address{};
    socklen_t size = sizeof address;
    check(::getsockname(listener_.get(), reinterpret_cast<sockaddr*>(&address), &size), "getsockname");
    return ntohs(address.sin_port);
}

void Server::watch(int ident, int filter, int flags, Connection* connection, unsigned fflags, long data) {
    struct kevent change;
    EV_SET(&change, ident, filter, flags, fflags, data, connection);
    check(::kevent(queue_.get(), &change, 1, nullptr, 0, nullptr), "kevent");
}

void Server::run() {
    bool stopping = false;
    std::array<struct kevent, 256> ready;
    while (!stopping || !jobs_.empty()) {
        const int count = ::kevent(queue_.get(), nullptr, 0, ready.data(), static_cast<int>(ready.size()), nullptr);
        if (count < 0 && errno != EINTR) throw_errno("kevent");
        for (int i = 0; i < count; i++) {
            const struct kevent& event = ready[static_cast<std::size_t>(i)];
            auto* connection = static_cast<Connection*>(event.udata);
            if (event.filter == EVFILT_SIGNAL) {
                // Commands already running are finished and answered first.
                stopping = true;
                listener_.reset();
            } else if (event.filter == EVFILT_USER) {
                handle_reports();
            } else if (!connection) {
                accept_all();
            } else if (connection->closed) {
                continue;
            } else if (event.filter == EVFILT_TIMER) {
                connection->closed = true;
            } else if (event.filter == EVFILT_READ) {
                on_readable(*connection);
            } else {
                on_writable(*connection);
            }
        }
        flush_events();
        remove_closed();
    }
    for (const auto& connection : connections_) {
        if (!connection->websocket || connection->closing) continue;
        ws::append_close(connection->out, ws::CloseCode::going_away);
        send(*connection);
    }
    connections_.clear();
}

void Server::accept_all() {
    while (true) {
        Fd fd(::accept(listener_.get(), nullptr, nullptr));
        // Nobody is waiting, or this client left again. When descriptors run out it stays queued.
        if (fd.get() < 0) return;
        const int on = 1;
        ::fcntl(fd.get(), F_SETFL, O_NONBLOCK);
        set_close_on_exec(fd.get());
        ::setsockopt(fd.get(), IPPROTO_TCP, TCP_NODELAY, &on, sizeof on);
        auto connection = std::make_unique<Connection>();
        connection->fd = std::move(fd);
        connection->id = next_connection_++;
        watch(connection->fd.get(), EVFILT_READ, EV_ADD, connection.get());
        connections_.push_back(std::move(connection));
    }
}

void Server::on_readable(Connection& connection) {
    const ssize_t count = ::read(connection.fd.get(), read_buffer_.data(), read_buffer_.size());
    if (count < 0) {
        if (errno != EAGAIN && errno != EINTR) connection.closed = true;
        return;
    }
    if (count == 0) {
        connection.input_ended = true;
        if (connection.websocket || connection.write_closed) {
            connection.closed = true;
        } else if (!connection.busy) {
            close_after_sending(connection);
        } else {
            update_interest(connection);
        }
        return;
    }
    if (connection.closing) return;
    connection.in.append(read_buffer_, 0, static_cast<std::size_t>(count));
    connection.websocket ? serve_websocket(connection) : serve_http(connection);
}

void Server::on_writable(Connection& connection) {
    send(connection);
    if (!connection.closed && !connection.websocket) serve_http(connection);
}

void Server::serve_http(Connection& connection) {
    std::size_t used = 0;
    try {
        // A client that does not read its answers is not given more of them.
        while (!connection.busy && !connection.closing && !connection.websocket && connection.out.size() < 1024 * 1024) {
            const ParseResult parsed = parse_request(std::string_view(connection.in).substr(used));
            if (!parsed.request) {
                if (parsed.wants_continue && !std::exchange(connection.told_to_continue, true)) {
                    connection.out += "HTTP/1.1 100 Continue\r\n\r\n";
                }
                break;
            }
            connection.told_to_continue = false;
            serve_request(connection, *parsed.request);
            used += parsed.request->size;
        }
    } catch (const HttpError& error) {
        append_response(connection.out, error_response(error.status, error.what()), false);
        connection.closing = true;
    }
    connection.in.erase(0, used);
    if (connection.websocket) {
        // The client may have sent frames right behind the handshake.
        serve_websocket(connection);
    } else {
        send(connection);
    }
}

void Server::serve_request(Connection& connection, const Request& request) {
    Response response;
    try {
        if (request.path == "/ws") {
            upgrade(connection, request);
            return;
        }
        Api::Result result = api_.handle(request);
        if (result.command) {
            start_job(connection, *result.command, request.keep_alive);
            return;
        }
        response = std::move(*result.response);
    } catch (const HttpError& error) {
        response = error_response(error.status, error.what());
    } catch (const std::exception& error) {
        std::println(stderr, "internal error: {}", error.what());
        response = error_response(500, "internal error");
    }
    append_response(connection.out, response, request.keep_alive);
    if (!request.keep_alive) connection.closing = true;
}

void Server::upgrade(Connection& connection, const Request& request) {
    api_.check_upgrade(request);
    connection.out += "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
                      websocket_accept(request.header("sec-websocket-key")) + "\r\n\r\n";
    // Events published before this client joined are not for it.
    flush_events();
    connection.websocket = true;
    subscribers_++;
}

void Server::serve_websocket(Connection& connection) {
    try {
        while (!connection.closing) {
            const auto message = connection.decoder.next(connection.in);
            if (!message) break;
            if (message->opcode == ws::Opcode::close) {
                ws::append_frame(connection.out, ws::Opcode::close, std::string_view(message->payload).substr(0, 2));
                connection.closing = true;
            } else if (message->opcode == ws::Opcode::ping) {
                ws::append_frame(connection.out, ws::Opcode::pong, message->payload);
            } else if (message->opcode == ws::Opcode::text) {
                if (const auto pong = pong_for(message->payload)) ws::append_frame(connection.out, ws::Opcode::text, *pong);
            }
        }
    } catch (const ws::ProtocolError& error) {
        ws::append_close(connection.out, error.code);
        connection.closing = true;
    }
    send(connection);
}

void Server::start_job(Connection& connection, const Command& command, bool keep_alive) {
    const std::uint64_t id = next_job_++;
    std::thread thread = start_command(command, id, [this](ExecUpdate update) { report(std::move(update)); });
    jobs_.emplace(id, Job{connection.id, keep_alive, 0, std::move(thread)});
    connection.busy = true;
}

/// Called on a command's thread: hands the update to the event loop.
void Server::report(ExecUpdate update) {
    {
        const std::lock_guard lock(reports_mutex_);
        reports_.push_back(std::move(update));
    }
    watch(0, EVFILT_USER, 0, nullptr, NOTE_TRIGGER);
}

void Server::handle_reports() {
    std::vector<ExecUpdate> reports;
    {
        const std::lock_guard lock(reports_mutex_);
        reports.swap(reports_);
    }
    for (const ExecUpdate& update : reports) {
        const auto found = jobs_.find(update.exec_id);
        Job& job = found->second;
        for (const std::string& line : update.lines) {
            std::string event;
            json::append(event, R"({"type":"exec_chunk","execId":)", static_cast<std::int64_t>(update.exec_id));
            json::append(event, R"(,"seq":)", job.lines++);
            json::append(event, R"(,"line":)", line);
            publish(event + '}');
        }
        if (!update.finished) continue;

        job.thread.join();
        const Job done = std::move(job);
        jobs_.erase(found);
        const auto owner = std::ranges::find(connections_, done.connection_id, [](const auto& c) { return c->id; });
        if (owner == connections_.end() || (*owner)->closed) continue;
        Connection& connection = **owner;
        Response response = error_response(update.status, update.error);
        if (update.status == 200) {
            response.body.clear();
            json::append(response.body, R"({"ok":true,"lines":)", done.lines);
            json::append(response.body, R"(,"bytes":)", update.bytes);
            response.body += '}';
        }
        append_response(connection.out, response, done.keep_alive);
        connection.busy = false;
        if (!done.keep_alive || connection.input_ended) connection.closing = true;
        serve_http(connection);
    }
}

void Server::publish(std::string_view event) {
    if (subscribers_ > 0) ws::append_frame(events_, ws::Opcode::text, event);
}

void Server::flush_events() {
    if (events_.empty()) return;
    for (const auto& connection : connections_) {
        if (connection->websocket && !connection->closing && !connection->closed) send(*connection, events_);
    }
    events_.clear();
}

/// Sends what is waiting, then `extra`. Keeps what the socket does not take yet.
void Server::send(Connection& connection, std::string_view extra) {
    if (connection.closed) return;
    const auto write = [&connection](std::string_view bytes) -> std::size_t {
        const ssize_t count = ::write(connection.fd.get(), bytes.data(), bytes.size());
        if (count >= 0) return static_cast<std::size_t>(count);
        if (errno != EAGAIN && errno != EINTR) connection.closed = true;
        return 0;
    };
    if (!connection.out.empty()) {
        connection.sent += write(std::string_view(connection.out).substr(connection.sent));
        if (connection.sent == connection.out.size()) {
            connection.out.clear();
            connection.sent = 0;
        }
    }
    if (connection.out.empty() && !extra.empty()) extra.remove_prefix(write(extra));
    if (connection.out.size() - connection.sent + extra.size() > max_backlog) connection.closed = true;
    if (connection.closed) return;
    connection.out += extra;
    if (connection.closing && connection.out.empty()) close_after_sending(connection);
    update_interest(connection);
}

/// Ends our side once `out` is sent, then waits briefly for the client to end its side. Closing at
/// once could make the client lose the last answer.
void Server::close_after_sending(Connection& connection) {
    connection.closing = true;
    if (!connection.out.empty()) return update_interest(connection);
    if (connection.input_ended) {
        connection.closed = true;
    } else if (!std::exchange(connection.write_closed, true)) {
        ::shutdown(connection.fd.get(), SHUT_WR);
        watch(connection.fd.get(), EVFILT_TIMER, EV_ADD | EV_ONESHOT, &connection, 0, linger_ms);
    }
}

void Server::update_interest(Connection& connection) {
    if (connection.closed) return;
    const bool waiting = !connection.out.empty();
    const bool read = !connection.input_ended && !connection.busy && (connection.websocket || !waiting);
    if (std::exchange(connection.watching_read, read) != read) {
        watch(connection.fd.get(), EVFILT_READ, EV_ADD | (read ? EV_ENABLE : EV_DISABLE), &connection);
    }
    if (std::exchange(connection.watching_write, waiting) != waiting) {
        watch(connection.fd.get(), EVFILT_WRITE, waiting ? EV_ADD : EV_DELETE, &connection);
    }
}

void Server::remove_closed() {
    std::erase_if(connections_, [this](const auto& connection) {
        if (!connection->closed) return false;
        if (connection->websocket) subscribers_--;
        // Unlike the socket's own events, a timer outlives the descriptor.
        if (connection->write_closed) {
            struct kevent change;
            EV_SET(&change, connection->fd.get(), EVFILT_TIMER, EV_DELETE, 0, 0, nullptr);
            // Fails when the timer has already fired.
            ::kevent(queue_.get(), &change, 1, nullptr, 0, nullptr);
        }
        return true;
    });
}

}  // namespace bridge
