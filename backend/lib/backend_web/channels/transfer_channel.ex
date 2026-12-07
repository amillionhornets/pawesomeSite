defmodule BackendWeb.TransferChannel do
  use BackendWeb, :channel

  # Files are relayed between the members of a room in base64 chunks. Nothing
  # is stored on the server; these limits only bound what a client can push.
  # Keep them in sync with assets/js/fileTransfer.js.
  @max_file_size 100 * 1024 * 1024
  # 64 KiB of raw bytes is 87,384 base64 characters.
  @max_chunk_size 88_000
  @max_room_size 2

  @impl true
  def join("transfer:" <> room_id, _payload, socket) do
    if take_seat(room_id) do
      {:ok, assign(socket, :room_id, room_id)}
    else
      {:error, %{reason: "room is full"}}
    end
  end

  # A room has @max_room_size seats, each a unique key in the registry. Claiming
  # a key is atomic, so two people joining at once cannot both get the last
  # seat, and the registry frees the seat when this channel process exits.
  defp take_seat(room_id) do
    Enum.any?(1..@max_room_size, fn seat ->
      match?({:ok, _pid}, Registry.register(Backend.TransferRooms, {room_id, seat}, nil))
    end)
  end

  @impl true
  def handle_in("message", %{"message" => message, "sender" => sender}, socket) do
    broadcast!(socket, "message", %{
      message: message,
      sender: sender
    })

    {:noreply, socket}
  end

  def handle_in("file_start", %{"id" => id, "name" => name, "size" => size} = payload, socket)
      when is_binary(id) and is_binary(name) and is_integer(size) and size >= 0 do
    if size > @max_file_size do
      {:reply, {:error, %{reason: "file too large"}}, socket}
    else
      broadcast_from!(socket, "file_start", %{
        id: id,
        name: name,
        size: size,
        type: content_type(payload)
      })

      {:reply, :ok, socket}
    end
  end

  # Replying to every chunk lets the sender wait for the ack before pushing the
  # next one, so a large file never piles up in the socket buffer.
  def handle_in("file_chunk", %{"id" => id, "data" => data}, socket)
      when is_binary(id) and is_binary(data) do
    if byte_size(data) > @max_chunk_size do
      {:reply, {:error, %{reason: "chunk too large"}}, socket}
    else
      broadcast_from!(socket, "file_chunk", %{id: id, data: data})
      {:reply, :ok, socket}
    end
  end

  def handle_in(event, %{"id" => id}, socket)
      when event in ["file_end", "file_cancel"] and is_binary(id) do
    broadcast_from!(socket, event, %{id: id})
    {:reply, :ok, socket}
  end

  defp content_type(%{"type" => type}) when is_binary(type), do: type
  defp content_type(_payload), do: ""
end
