defmodule BackendWeb.TransferChannelTest do
  use BackendWeb.ChannelCase

  setup do
    {:ok, _, socket} =
      BackendWeb.FileTransferSocket
      |> socket()
      |> subscribe_and_join(BackendWeb.TransferChannel, "transfer:lobby")

    %{socket: socket}
  end

  test "a room holds two people and frees the seat when one leaves", %{socket: first} do
    join = fn ->
      BackendWeb.FileTransferSocket
      |> socket()
      |> subscribe_and_join(BackendWeb.TransferChannel, "transfer:lobby")
    end

    assert {:ok, _, _second} = join.()
    assert {:error, %{reason: "room is full"}} = join.()

    Process.unlink(first.channel_pid)
    ref = Process.monitor(first.channel_pid)
    leave(first)
    assert_receive {:DOWN, ^ref, _, _, _}
    # The registry frees the seat just after the process exits.
    Process.sleep(50)

    assert {:ok, _, _third} = join.()
  end

  test "message is broadcast to the room", %{socket: socket} do
    push(socket, "message", %{"message" => "hi", "sender" => "abc"})
    assert_broadcast "message", %{message: "hi", sender: "abc"}
  end

  test "a file is relayed to the rest of the room but not back to the sender", %{socket: socket} do
    data = Base.encode64("hello")

    ref =
      push(socket, "file_start", %{
        "id" => "t1",
        "name" => "a.txt",
        "size" => 5,
        "type" => "text/plain"
      })

    assert_reply ref, :ok
    assert_broadcast "file_start", %{id: "t1", name: "a.txt", size: 5, type: "text/plain"}

    ref = push(socket, "file_chunk", %{"id" => "t1", "data" => data})
    assert_reply ref, :ok
    assert_broadcast "file_chunk", %{id: "t1", data: ^data}

    ref = push(socket, "file_end", %{"id" => "t1"})
    assert_reply ref, :ok
    assert_broadcast "file_end", %{id: "t1"}

    refute_push "file_start", _
    refute_push "file_chunk", _
    refute_push "file_end", _
  end

  test "file_cancel is relayed", %{socket: socket} do
    ref = push(socket, "file_cancel", %{"id" => "t1"})
    assert_reply ref, :ok
    assert_broadcast "file_cancel", %{id: "t1"}
  end

  test "oversized files and chunks are rejected", %{socket: socket} do
    ref =
      push(socket, "file_start", %{"id" => "t1", "name" => "big", "size" => 100 * 1024 * 1024 + 1})

    assert_reply ref, :error, %{reason: "file too large"}
    refute_broadcast "file_start", _

    ref = push(socket, "file_chunk", %{"id" => "t1", "data" => String.duplicate("A", 88_001)})
    assert_reply ref, :error, %{reason: "chunk too large"}
    refute_broadcast "file_chunk", _
  end
end
