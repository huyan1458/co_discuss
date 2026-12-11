"""Pass external members' and guests' sealed requests to the computer that holds their room.

A site others reach is itself the meeting place: no Cloudflare relay is involved. It verifies no signature,
reads no request and keeps nothing on disk. Invites, redemption, signatures and read grants are the
computer's alone (runner/external_gateway.mjs). A request waits in memory until the computer claims it with
its commands and answers; a restart drops what waits and the sender retries.
"""

import re
import threading
import time

from .admin import AdminError
from .remote_launch import COMMAND_ID, valid_envelope
from .texts import Text

# Each held request occupies a server thread, so one computer takes only a few at once.
CONCURRENT_MAX = 6
WAIT_SECONDS = 20
ANSWER_BYTES_MAX = 2 * 1024 * 1024
MEMBERS_MAX = 500
MEMBER_ID = re.compile(r"[0-9a-f]{32}")


class ExternalMailbox:
    """The requests waiting for a computer, and whom each computer said it would answer."""

    def __init__(self):
        self.changed = threading.Condition()
        self.listed = {}  # machine_id -> ({member_id: until_ms}, pair_until_ms)
        self.waiting = {}  # machine_id -> {command_id: {"item", "claimed", "answer"}}

    def publish(self, machine_id, value):
        """Take the list a computer sent with its sync; a malformed one lists nobody."""
        value = value if isinstance(value, dict) else {}
        members = value.get("members") if isinstance(value.get("members"), list) else []
        pair_until = value.get("pair_until")
        listed = {item["id"]: item["until"] for item in members[:MEMBERS_MAX]
                  if isinstance(item, dict) and isinstance(item.get("id"), str) and MEMBER_ID.fullmatch(item["id"])
                  and type(item.get("until")) is int}
        with self.changed:
            self.listed[machine_id] = (listed, pair_until if type(pair_until) is int else 0)

    def forget(self, machine_id):
        """Drop what an unbound computer published."""
        with self.changed:
            self.listed.pop(machine_id, None)

    def published(self, machine_id):
        """Whether this computer has told the site whom it answers since the site started."""
        with self.changed:
            return machine_id in self.listed

    def pair_open(self, machine_id):
        """Whether the computer has an invite still waiting to be redeemed."""
        with self.changed:
            return self.listed.get(machine_id, ({}, 0))[1] > time.time() * 1000

    def member_listed(self, machine_id, member_id):
        """Whether the computer lists this external key and it has not lapsed."""
        with self.changed:
            return self.listed.get(machine_id, ({}, 0))[0].get(member_id, 0) > time.time() * 1000

    def open_to_outsiders(self, machine_id):
        """Whether anyone without an account has reason to reach this computer."""
        with self.changed:
            members, pair_until = self.listed.get(machine_id, ({}, 0))
            now = time.time() * 1000
            return pair_until > now or any(until > now for until in members.values())

    def deliver(self, machine_id, payload, entry):
        """Hold one sealed request until the computer answers it; None when it did not in time."""
        command_id = payload.get("id")
        if not isinstance(command_id, str) or not COMMAND_ID.fullmatch(command_id):
            raise ValueError(Text('命令编号无效'))
        item = {"id": command_id, "envelope": valid_envelope(payload.get("envelope"), with_key=True), "external": entry}
        wait = payload.get("wait")
        wait = min(max(wait / 1000, 1), WAIT_SECONDS) if type(wait) is int else WAIT_SECONDS
        with self.changed:
            queue = self.waiting.setdefault(machine_id, {})
            if command_id in queue:
                raise FileExistsError(Text('命令编号已使用'))
            if len(queue) >= CONCURRENT_MAX:
                raise AdminError(Text('请求过多，请稍后再试'), 503)
            slot = queue[command_id] = {"item": item, "claimed": False, "answer": None}
            try:
                self.changed.wait_for(lambda: slot["answer"] is not None, wait)
                return slot["answer"]
            finally:
                del queue[command_id]

    def claim(self, machine_id):
        """Hand the computer every request it has not taken yet."""
        with self.changed:
            slots = [slot for slot in self.waiting.get(machine_id, {}).values() if not slot["claimed"]]
            for slot in slots:
                slot["claimed"] = True
            return [slot["item"] for slot in slots]

    def finish(self, machine_id, command_id, answer):
        """Release the waiting sender with the computer's answer: a status and the body to send as it is."""
        status = answer.get("status") if isinstance(answer, dict) else None
        if type(status) is not int or not 200 <= status < 600 or not isinstance(answer.get("body"), dict):
            raise ValueError(Text('加密命令格式无效'))
        with self.changed:
            slot = self.waiting.get(machine_id, {}).get(command_id)
            if not slot or not slot["claimed"]:
                raise LookupError(Text('命令不存在或已过期'))
            slot["answer"] = (status, answer["body"])
            self.changed.notify_all()
        return {"id": command_id, "status": "done"}
