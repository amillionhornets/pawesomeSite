import socket from "./file_transfer_socket.js";

// Keep these in sync with BackendWeb.TransferChannel.
const CHUNK_SIZE = 64 * 1024;
const MAX_FILE_SIZE = 100 * 1024 * 1024;

let channel = null;
let sending = false;
const clientId = crypto.randomUUID();
// Files other users are currently sending us, keyed by transfer id.
const incoming = new Map();

function setStatus(text) {
    document.getElementById("joinStatus").innerText = text;
}

function addLine(text) {
    const line = document.createElement("p");
    line.textContent = text;
    document.getElementById("messages").appendChild(line);
    return line;
}

function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function percent(done, total) {
    return total === 0 ? 100 : Math.floor((done / total) * 100);
}

function toBase64(bytes) {
    let binary = "";
    // Spread in small pieces: one huge argument list overflows the call stack.
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

function fromBase64(data) {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

// Push and wait for the server's reply, so chunks go out one at a time.
function pushAndWait(target, event, payload) {
    return new Promise((resolve, reject) => {
        target.push(event, payload)
            .receive("ok", resolve)
            .receive("error", response => reject(new Error(response.reason || "rejected by server")))
            .receive("timeout", () => reject(new Error("timed out")));
    });
}

function failIncoming(id, reason) {
    const transfer = incoming.get(id);
    if (!transfer) return;
    transfer.line.textContent = `Other User: ${transfer.name} ${reason}`;
    incoming.delete(id);
}

function joinRoom() {
    const roomName = document.getElementById("roomName").value.trim();

    if (!roomName) {
        setStatus("Please enter a room name!");
        return;
    }

    if (channel && channel.topic === `transfer:${roomName}`) {
        // Already in (or joining) this room; rejoining would compete for our own seat.
        return;
    }

    if (channel) {
        channel.leave();
        for (const id of [...incoming.keys()]) {
            failIncoming(id, "was interrupted (left the room)");
        }
    }

    const room = socket.channel(`transfer:${roomName}`, {});
    channel = room;

    room.join()
        .receive("ok", () => {
            setStatus(`Connected to room: ${roomName}`);
        })
        .receive("error", error => {
            // Leave so the client stops retrying the join in the background.
            room.leave();
            if (channel === room) {
                channel = null;
            }
            setStatus(error.reason === "room is full"
                ? `Room ${roomName} is full! Only two people can be in a room.`
                : `Failed to join room: ${JSON.stringify(error)}`);
        });

    channel.on("message", payload => {
        if (payload.sender === clientId) {
            return;
        }
        addLine(`Other User: ${payload.message}`);
    });

    channel.on("file_start", ({id, name, size, type}) => {
        incoming.set(id, {
            name,
            size,
            type,
            chunks: [],
            received: 0,
            line: addLine(`Other User: receiving ${name} (${formatSize(size)})... 0%`)
        });
    });

    channel.on("file_chunk", ({id, data}) => {
        const transfer = incoming.get(id);
        if (!transfer) return;

        const bytes = fromBase64(data);
        transfer.received += bytes.length;
        if (transfer.received > transfer.size) {
            failIncoming(id, "was dropped (more data than announced)");
            return;
        }
        transfer.chunks.push(bytes);
        transfer.line.textContent =
            `Other User: receiving ${transfer.name} (${formatSize(transfer.size)})... ${percent(transfer.received, transfer.size)}%`;
    });

    channel.on("file_end", ({id}) => {
        const transfer = incoming.get(id);
        if (!transfer) return;
        if (transfer.received !== transfer.size) {
            failIncoming(id, "arrived incomplete");
            return;
        }
        incoming.delete(id);

        const blob = new Blob(transfer.chunks, {type: transfer.type || "application/octet-stream"});
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = transfer.name;
        link.textContent = `${transfer.name} (${formatSize(transfer.size)})`;
        transfer.line.textContent = "Other User sent a file: ";
        transfer.line.appendChild(link);
    });

    channel.on("file_cancel", ({id}) => failIncoming(id, "was cancelled by the sender"));
}

function sendMessage() {
    if (!channel) {
        setStatus("You must join a room first!");
        return;
    }

    const message = document.getElementById("roomMessage").value;
    channel.push("message", {message, sender: clientId});
    addLine(`You: ${message}`);
}

async function sendFile() {
    if (!channel) {
        setStatus("You must join a room first!");
        return;
    }
    if (sending) {
        setStatus("Wait for the current file to finish sending!");
        return;
    }

    const file = document.getElementById("roomFile").files[0];
    if (!file) {
        setStatus("Please choose a file first!");
        return;
    }
    if (file.size > MAX_FILE_SIZE) {
        setStatus(`That file is too big! The limit is ${formatSize(MAX_FILE_SIZE)}.`);
        return;
    }

    // Hold on to this room's channel in case the user joins another mid-send.
    const room = channel;
    const id = crypto.randomUUID();
    const label = `${file.name} (${formatSize(file.size)})`;
    const line = addLine(`You: sending ${label}... 0%`);
    sending = true;

    try {
        await pushAndWait(room, "file_start", {
            id,
            name: file.name,
            size: file.size,
            type: file.type
        });

        for (let offset = 0; offset < file.size; offset += CHUNK_SIZE) {
            const buffer = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
            await pushAndWait(room, "file_chunk", {id, data: toBase64(new Uint8Array(buffer))});
            line.textContent =
                `You: sending ${label}... ${percent(Math.min(offset + CHUNK_SIZE, file.size), file.size)}%`;
        }

        await pushAndWait(room, "file_end", {id});
        line.textContent = `You: sent ${label}`;
    } catch (error) {
        line.textContent = `You: failed to send ${label} (${error.message})`;
        room.push("file_cancel", {id});
    } finally {
        sending = false;
    }
}

// app.js is loaded on every page, but only the files page has these controls.
if (document.getElementById("joinButton")) {
    document.getElementById("joinButton").addEventListener("click", joinRoom);
    document.getElementById("sendMessage").addEventListener("click", sendMessage);
    document.getElementById("sendFile").addEventListener("click", sendFile);
}
