"""Read-only MTProto source. No application imports, auth changes, or sends.

The caller supplies a host-authorized scope. This source is not an authorization
replacement and must not be exposed as a public/model-selected endpoint.
"""
import asyncio
import base64
import json

MAX_IDS = 100
MAX_BYTES = 20 * 1024 * 1024
SUPPORTED_BOT_ID = 1675873115


def validate_request(request):
    if not isinstance(request, dict) or set(request) - {"operation", "scope", "ids", "messageId", "maxBytes"}:
        raise ValueError("INVALID_REQUEST")
    scope = request.get("scope", {})
    if set(scope) != {"accountId", "chatId", "threadId", "botUserId", "currentMessageId"}:
        raise ValueError("INVALID_SCOPE")
    if scope["botUserId"] != SUPPORTED_BOT_ID:
        raise ValueError("UNSUPPORTED_BOT_ACCOUNT")
    if not isinstance(scope["accountId"], str) or not scope["accountId"]:
        raise ValueError("INVALID_ACCOUNT")
    chat_id = int(scope["chatId"])
    if chat_id >= 0 or str(chat_id) != str(scope["chatId"]):
        raise ValueError("GROUP_ONLY")
    if scope["currentMessageId"] is not None and not _positive(scope["currentMessageId"]):
        raise ValueError("INVALID_CURRENT_MESSAGE")
    if scope["threadId"] is not None and not _positive(scope["threadId"]):
        raise ValueError("INVALID_TOPIC")
    operation = request.get("operation")
    if operation not in ("fetch", "download", "head"):
        raise ValueError("INVALID_OPERATION")
    if operation == "head":
        return scope, []
    ids = request.get("ids") if operation == "fetch" else [request.get("messageId")]
    if not isinstance(ids, list) or not 1 <= len(ids) <= MAX_IDS or len(set(ids)) != len(ids):
        raise ValueError("INVALID_MESSAGE_IDS")
    if any(not _positive(i) or (scope["currentMessageId"] is not None and i > scope["currentMessageId"]) for i in ids):
        raise ValueError("INVALID_MESSAGE_IDS")
    if operation == "download" and not 1 <= request.get("maxBytes", 0) <= MAX_BYTES:
        raise ValueError("INVALID_MEDIA_BOUND")
    return scope, ids


def _positive(value):
    return type(value) is int and 0 < value < 2**53


def message_topic(message, forum):
    if not forum:
        return None
    reply = getattr(message, "reply_to", None)
    if reply and getattr(reply, "forum_topic", False):
        return getattr(reply, "reply_to_top_id", None) or getattr(reply, "reply_to_msg_id", None)
    if type(getattr(message, "action", None)).__name__ == "MessageActionTopicCreate":
        return message.id
    # In a verified forum, Telegram's General topic uses topic ID 1 and omits
    # forum reply headers on its top-level messages. Never apply this to a DM.
    return 1


def normalize_message(message, chat, bot_id):
    # These values come from Telegram objects, never from request parameters.
    from telethon.utils import get_peer_id
    chat_id = get_peer_id(chat)
    if get_peer_id(message.peer_id) != chat_id:
        raise ValueError("SOURCE_CHAT_MISMATCH")
    is_supergroup = bool(getattr(chat, "megagroup", False))
    is_basic_group = type(chat).__name__ == "Chat"
    if not is_supergroup and not is_basic_group:
        raise ValueError("SOURCE_NOT_GROUP")
    forum = bool(getattr(chat, "forum", False))
    topic = message_topic(message, forum)
    file = getattr(message, "file", None)
    photo = bool(getattr(message, "photo", None))
    document = bool(getattr(message, "document", None))
    attachment = None
    if file and (photo or document):
        attachment = {"type": "photo" if photo else "document", "name": file.name,
                      "mime": file.mime_type, "size": file.size}
    entities = []
    for entity in getattr(message, "entities", None) or []:
        if type(entity).__name__ == "MessageEntityBotCommand":
            entities.append({"type": "bot_command", "offset": entity.offset, "length": entity.length})
    sender = getattr(message, "sender", None)
    sender_id = getattr(message, "sender_id", None)
    sender_info = {"id": sender_id, "is_bot": bool(getattr(sender, "bot", False)) or sender_id == bot_id}
    for name in ("username", "first_name", "last_name"):
        value = getattr(sender, name, None)
        if value:
            sender_info[name] = value
    body = getattr(message, "message", "") or ""
    source = {"message_id": message.id, "chat": {"id": chat_id,
        "type": "supergroup" if is_supergroup else "group", "is_forum": forum},
        "from": sender_info, "text": body, "entities": entities}
    if topic is not None:
        source["message_thread_id"] = topic
        source["is_topic_message"] = True
    return {"messageId": message.id, "chatId": str(chat_id), "botUserId": bot_id,
        "chatType": source["chat"]["type"], "threadId": topic, "topicVerified": True,
        "timestamp": message.date.isoformat() if message.date else None,
        "senderId": str(sender_id) if sender_id is not None else None, "body": body,
        "replyToId": getattr(message, "reply_to_msg_id", None), "attachment": attachment,
        "historyEligible": True, "sourceMessage": source}


async def retrieve(client, request, peer):
    scope, ids = validate_request(request)
    me = await client.get_me()
    if not me or me.id != scope["botUserId"] or not me.bot:
        raise ValueError("SOURCE_ACCOUNT_MISMATCH")
    chat = await client.get_entity(peer)
    from telethon.utils import get_peer_id
    if str(get_peer_id(chat)) != str(scope["chatId"]):
        raise ValueError("SOURCE_CHAT_MISMATCH")
    if request["operation"] == "head":
        # This is an archive high-water mark, never claimed to be the newest
        # Telegram message. No bodies, other chats, or private DM rows are read.
        import os
        from datetime import datetime, timezone
        from sqlalchemy import create_engine, text
        engine = create_engine(os.environ["SUPABASE_DATABASE_URL"])
        try:
            with engine.connect() as connection:
                connection.exec_driver_sql("SET TRANSACTION READ ONLY")
                connection.exec_driver_sql("SET LOCAL statement_timeout='8000'")
                anchor = connection.execute(text("""SELECT GREATEST(
                    COALESCE((SELECT MAX(telegram_message_id) FROM message_log WHERE chat_id=:chat),0),
                    COALESCE((SELECT MAX(telegram_message_id) FROM message_sync WHERE chat_id=:chat),0))"""),
                    {"chat": int(scope["chatId"])}).scalar()
        finally:
            engine.dispose()
        if not _positive(anchor):
            raise ValueError("RECORDED_HISTORY_ANCHOR_UNAVAILABLE")
        return {"botUserId": me.id, "chatId": str(get_peer_id(chat)), "anchorMessageId": anchor,
                "anchorKind": "latest-recorded-group-id", "observedAt": datetime.now(timezone.utc).isoformat()}
    raw = await client.get_messages(peer, ids=ids, wait_time=0)
    nodes, originals = [], {}
    for m in raw:
        if not m or not getattr(m, "date", None):
            continue
        if m.id not in ids or m.id in originals:
            raise ValueError("SOURCE_MESSAGE_MISMATCH")
        node = normalize_message(m, chat, me.id)
        # Filter exact topic at source as well as at the native host boundary.
        if node["threadId"] != scope["threadId"]:
            continue
        originals[m.id] = m
        nodes.append(node)
    result = {"botUserId": me.id, "chatId": str(get_peer_id(chat)), "messages": nodes}
    if request["operation"] == "download":
        if len(nodes) != 1:
            raise ValueError("ATTACHMENT_NOT_IN_SCOPE")
        node = nodes[0]
        size = (node.get("attachment") or {}).get("size")
        if not _positive(size) or size > request["maxBytes"]:
            raise ValueError("ATTACHMENT_TOO_LARGE_OR_UNKNOWN")
        data = await client.download_media(originals[node["messageId"]], file=bytes)
        if not isinstance(data, bytes) or len(data) > request["maxBytes"] or len(data) != size:
            raise ValueError("ATTACHMENT_SIZE_CHANGED")
        result["dataBase64"] = base64.b64encode(data).decode("ascii")
    return result


async def run_existing_bot(request):
    # Fixed existing production bot, copied into memory through a READ ONLY
    # SQLite connection. No start(), sign_in(), exported sessions or dialogs.
    import os
    import sqlite3
    from telethon import TelegramClient
    from telethon.crypto import AuthKey
    from telethon.sessions import MemorySession
    from telethon.tl.types import InputPeerChannel, InputPeerChat
    scope, _ = validate_request(request)
    chat_id = int(scope["chatId"])
    with sqlite3.connect("file:/home/office/projects/telegram_bot/sessions/bot.session?mode=ro", uri=True) as db:
        auth = db.execute("SELECT dc_id,server_address,port,auth_key FROM sessions LIMIT 1").fetchone()
        entity = db.execute("SELECT hash FROM entities WHERE id=?", (chat_id,)).fetchone()
    if not auth or not auth[3]:
        raise ValueError("EXISTING_BOT_SESSION_UNAVAILABLE")
    if str(chat_id).startswith("-100"):
        if not entity:
            raise ValueError("CURRENT_GROUP_PEER_UNAVAILABLE")
        peer = InputPeerChannel(int(str(chat_id)[4:]), entity[0])
    else:
        peer = InputPeerChat(-chat_id)
    memory = MemorySession()
    memory.set_dc(auth[0], auth[1], auth[2])
    memory.auth_key = AuthKey(auth[3])
    client = TelegramClient(memory, int(os.environ["TBOT_API_ID"]), os.environ["TBOT_API_HASH"],
        receive_updates=False, auto_reconnect=False, connection_retries=1,
        request_retries=1, timeout=15, flood_sleep_threshold=0)
    try:
        await client.connect()
        return await asyncio.wait_for(retrieve(client, request, peer), timeout=35)
    finally:
        await client.disconnect()


async def main(request):
    try:
        print(json.dumps(await run_existing_bot(request), ensure_ascii=False))
    except ValueError as error:
        # Only deliberately constructed error codes are released. No arbitrary
        # Telegram/network exception text, environment data or credential paths.
        code = str(error)
        print(json.dumps({"error": code if code.isupper() and code.replace("_", "").isalnum() else "SOURCE_READ_FAILED"}))
    except Exception:
        print(json.dumps({"error": "SOURCE_READ_FAILED"}))
