# Builds the same sources with two compilers.
#
#   make -j clang      Apple Clang, one object per file; unchanged objects are reused
#   make ftlc          FTLC, all sources in one command, no cache
#   make ftlc-cache    the same with FTLC's own compile cache
#   make clean

CLANG ?= clang
CLANGXX ?= clang++
FTLC ?= $(HOME)/.ftlc/bin/ftlc
BUILD ?= build
export FTLC_CACHE_DIR ?= $(abspath $(BUILD))/ftlc-cache

SOURCES := $(wildcard src/*.cpp)
SQLITE := vendor/sqlite/sqlite3.c

# The options rusqlite's bundled build uses, so the C++ and Rust bridges run the same SQLite.
SQLITE_FLAGS := -DSQLITE_CORE -DSQLITE_DEFAULT_FOREIGN_KEYS=1 -DSQLITE_ENABLE_API_ARMOR \
  -DSQLITE_ENABLE_COLUMN_METADATA -DSQLITE_ENABLE_DBSTAT_VTAB -DSQLITE_ENABLE_FTS3 \
  -DSQLITE_ENABLE_FTS3_PARENTHESIS -DSQLITE_ENABLE_FTS5 -DSQLITE_ENABLE_JSON1 \
  -DSQLITE_ENABLE_LOAD_EXTENSION=1 -DSQLITE_ENABLE_RTREE -DSQLITE_ENABLE_STAT4 -DSQLITE_SOUNDEX \
  -DSQLITE_THREADSAFE=1 -DSQLITE_USE_URI -DHAVE_USLEEP=1 -DHAVE_ISNAN \
  -D_POSIX_THREAD_SAFE_FUNCTIONS

CXXFLAGS := -std=c++23 -O3 -Wall -Wextra -Isrc -Ivendor/sqlite
OBJECTS := $(SOURCES:src/%.cpp=$(BUILD)/clang/%.o)

.PHONY: clang ftlc ftlc-cache clean
clang: $(BUILD)/bridge-clang

$(BUILD)/bridge-clang: $(OBJECTS) $(BUILD)/clang/sqlite3.o
	$(CLANGXX) -O3 -o $@ $^

$(BUILD)/clang/%.o: src/%.cpp Makefile
	@mkdir -p $(@D)
	$(CLANGXX) $(CXXFLAGS) '-DBRIDGE_ENGINE="cpp-clang"' -MMD -c -o $@ $<

$(BUILD)/clang/sqlite3.o: $(SQLITE) Makefile
	@mkdir -p $(@D)
	$(CLANG) -O3 -w $(SQLITE_FLAGS) -c -o $@ $<

-include $(OBJECTS:.o=.d)

# FTLC takes whole programs: C and C++ sources go into one command and it uses every core.
# -O3 is its default. No -g, which would only make the build slower and the file larger. -w because
# warnings cannot be turned off for SQLite alone.
FTLC_COMMAND = $(FTLC) $(CXXFLAGS) -w $(SQLITE_FLAGS) '-DBRIDGE_ENGINE="cpp-ftlc"' \
  -o $(BUILD)/bridge-ftlc $(SOURCES) $(SQLITE)

ftlc:
	@mkdir -p $(BUILD)
	$(FTLC_COMMAND) --cache=off

ftlc-cache:
	@mkdir -p $(BUILD)
	$(FTLC_COMMAND) --cache

clean:
	rm -rf $(BUILD)
