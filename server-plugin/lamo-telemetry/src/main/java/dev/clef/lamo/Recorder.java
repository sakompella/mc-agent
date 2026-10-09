package dev.clef.lamo;

import java.io.BufferedWriter;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicLong;
import java.util.logging.Logger;

/**
 * Buffered, asynchronous JSONL output. Callers only enqueue events. One writer thread formats and writes them.
 * While a run is open, every event goes to {@code runs/<id>.jsonl}. Otherwise only discrete events (not tick
 * samples) go to {@code idle.jsonl}, which rolls over at {@link #IDLE_MAX_BYTES}.
 */
final class Recorder implements AutoCloseable {
    record RunSummary(Path file, long events, long bytes, Map<String, Long> byType) {}

    private sealed interface Item permits Line, Open, Close, Shutdown {}

    private record Line(Event event) implements Item {}

    private record Open(Path file, CompletableFuture<Void> done) implements Item {}

    private record Close(CompletableFuture<RunSummary> done) implements Item {}

    private record Shutdown() implements Item {}

    static final String TICK_SAMPLE = "tick";
    static final long IDLE_MAX_BYTES = 10L << 20;
    private static final long FLUSH_MS = 200;
    private static final long CONTROL_TIMEOUT_S = 5;

    private final Path runsDir;
    private final Path idleFile;
    private final int capacity;
    private final Logger log;
    private final LinkedBlockingQueue<Item> queue = new LinkedBlockingQueue<>();
    private final AtomicLong dropped = new AtomicLong();
    private final AtomicLong ioErrors = new AtomicLong();
    private final AtomicLong runEvents = new AtomicLong();
    private final Thread writer;
    private volatile RunId activeRun;

    Recorder(Path dataDir, int capacity, Logger log) throws IOException {
        this.runsDir = dataDir.resolve("runs");
        this.idleFile = dataDir.resolve("idle.jsonl");
        this.capacity = capacity;
        this.log = log;
        Files.createDirectories(runsDir);
        writer = new Thread(this::writeLoop, "lamo-telemetry-writer");
        writer.setDaemon(true);
        writer.start();
    }

    RunId activeRun() {
        return activeRun;
    }

    long queued() {
        return queue.size();
    }

    long dropped() {
        return dropped.get();
    }

    long ioErrors() {
        return ioErrors.get();
    }

    long runEvents() {
        return runEvents.get();
    }

    Path runFile(RunId id) {
        return runsDir.resolve(id.value() + ".jsonl");
    }

    /** Never blocks. When the writer is far behind, the event is dropped and counted. */
    void emit(Event event) {
        if (queue.size() >= capacity) {
            dropped.incrementAndGet();
            return;
        }
        queue.add(new Line(event));
    }

    /** Opens the run file. Fails if a run is open or the id was used before, so a run file is never overwritten. */
    void startRun(RunId id) throws IOException {
        if (activeRun != null) {
            throw new IllegalStateException("run " + activeRun.value() + " is already active");
        }
        Path file = runFile(id);
        if (Files.exists(file)) {
            throw new IllegalStateException("run id " + id.value() + " was used before");
        }
        CompletableFuture<Void> done = new CompletableFuture<>();
        queue.add(new Open(file, done));
        await(done);
        dropped.set(0);
        ioErrors.set(0);
        activeRun = id;
    }

    /** Returns after the run file is flushed and closed. */
    RunSummary stopRun() throws IOException {
        if (activeRun == null) {
            throw new IllegalStateException("no run is active");
        }
        activeRun = null;
        CompletableFuture<RunSummary> done = new CompletableFuture<>();
        queue.add(new Close(done));
        return await(done);
    }

    @Override
    public void close() {
        queue.add(new Shutdown());
        try {
            writer.join(TimeUnit.SECONDS.toMillis(CONTROL_TIMEOUT_S));
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private static <T> T await(CompletableFuture<T> future) throws IOException {
        try {
            return future.get(CONTROL_TIMEOUT_S, TimeUnit.SECONDS);
        } catch (ExecutionException e) {
            throw e.getCause() instanceof IOException io ? io : new IOException(e.getCause());
        } catch (TimeoutException e) {
            throw new IOException("writer thread did not answer in " + CONTROL_TIMEOUT_S + " s", e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException("interrupted", e);
        }
    }

    /** Only the writer thread touches these. */
    private static final class Sinks {
        BufferedWriter run;
        Path runFile;
        final Map<String, Long> byType = new TreeMap<>();
        long runCount;
        BufferedWriter idle;
        long idleBytes;
        long lastFlushMs = System.currentTimeMillis();
    }

    private void writeLoop() {
        Sinks sinks = new Sinks();
        try {
            while (true) {
                Item item = queue.poll(FLUSH_MS, TimeUnit.MILLISECONDS);
                if (item == null) {
                    flush(sinks);
                    continue;
                }
                try {
                    switch (item) {
                        case Line line -> write(sinks, line.event());
                        case Open open -> open(sinks, open);
                        case Close close -> close(sinks, close);
                        case Shutdown ignored -> {
                            closeQuietly(sinks.run);
                            closeQuietly(sinks.idle);
                            return;
                        }
                    }
                } catch (IOException e) {
                    failed(e);
                }
                if (System.currentTimeMillis() - sinks.lastFlushMs >= FLUSH_MS) {
                    flush(sinks);
                }
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private void failed(IOException e) {
        if (ioErrors.getAndIncrement() == 0) {
            log.warning("telemetry write failed: " + e);
        }
    }

    private void write(Sinks sinks, Event event) throws IOException {
        String line = Json.line(event);
        if (sinks.run != null) {
            sinks.run.write(line);
            sinks.run.write('\n');
            sinks.byType.merge(event.type(), 1L, Long::sum);
            sinks.runCount++;
            runEvents.set(sinks.runCount);
        } else if (!TICK_SAMPLE.equals(event.type())) {
            writeIdle(sinks, line);
        }
    }

    private void writeIdle(Sinks sinks, String line) throws IOException {
        if (sinks.idle == null) {
            sinks.idleBytes = Files.exists(idleFile) ? Files.size(idleFile) : 0;
            sinks.idle = Files.newBufferedWriter(idleFile, StandardCharsets.UTF_8, StandardOpenOption.CREATE, StandardOpenOption.APPEND);
        }
        sinks.idle.write(line);
        sinks.idle.write('\n');
        sinks.idleBytes += line.length() + 1;
        if (sinks.idleBytes > IDLE_MAX_BYTES) {
            sinks.idle.close();
            sinks.idle = null;
            Files.move(idleFile, idleFile.resolveSibling("idle.1.jsonl"), StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private void open(Sinks sinks, Open open) {
        try {
            sinks.run = Files.newBufferedWriter(open.file(), StandardCharsets.UTF_8, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE);
            sinks.runFile = open.file();
            sinks.byType.clear();
            sinks.runCount = 0;
            runEvents.set(0);
            open.done().complete(null);
        } catch (IOException e) {
            open.done().completeExceptionally(e);
        }
    }

    private void close(Sinks sinks, Close close) {
        try {
            sinks.run.close();
            RunSummary summary = new RunSummary(sinks.runFile, sinks.runCount, Files.size(sinks.runFile), Map.copyOf(sinks.byType));
            close.done().complete(summary);
        } catch (IOException e) {
            close.done().completeExceptionally(e);
        } finally {
            sinks.run = null;
        }
    }

    private void flush(Sinks sinks) {
        sinks.lastFlushMs = System.currentTimeMillis();
        try {
            if (sinks.run != null) {
                sinks.run.flush();
            }
            if (sinks.idle != null) {
                sinks.idle.flush();
            }
        } catch (IOException e) {
            failed(e);
        }
    }

    private static void closeQuietly(BufferedWriter writer) {
        if (writer == null) {
            return;
        }
        try {
            writer.close();
        } catch (IOException ignored) {
            // The server is shutting down; nothing useful is left to do with the error.
        }
    }
}
