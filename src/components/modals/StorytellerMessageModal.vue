<template>
  <Modal
    name="storyteller-message-modal"
    v-if="modals.storytellerMessage && targetPlayer && messageReminder"
    @close="toggleModal('storytellerMessage')"
  >
    <h3>
      说书人传信 · {{ playerIndex + 1 }}号位（{{
        targetPlayer.name || "空座位"
      }}）
    </h3>
    <p class="message-subtitle">
      {{
        session.isSpectator
          ? "仅你可见，删减记录不影响说书人端，也不会进入复盘记录"
          : "仅对方可见，你可随时单方面删除本端记录，不影响玩家已收到的消息，也不会进入复盘记录"
      }}
    </p>
    <div class="message-list">
      <div
        v-for="msg in messages"
        :key="msg.id"
        class="message-card"
      >
        <div class="message-meta">
          <span class="message-time">{{ formatTime(msg.createdAt) }}</span>
          <button
            type="button"
            class="message-delete-btn"
            @click="deleteMessage(msg.id)"
          >
            删除
          </button>
        </div>
        <div class="message-body">{{ msg.text }}</div>
      </div>
    </div>
    <div class="message-actions">
      <button
        v-if="canSendMore"
        type="button"
        class="action-btn primary"
        @click="sendAnotherMessage"
      >
        再发一条传信
      </button>
      <button
        type="button"
        class="action-btn danger"
        @click="deleteAllMessages"
      >
        全部删除
      </button>
      <button
        type="button"
        class="action-btn"
        @click="toggleModal('storytellerMessage')"
      >
        关闭
      </button>
    </div>
  </Modal>
</template>

<script>
import Modal from "./Modal";
import { mapMutations, mapState } from "vuex";

export default {
  components: { Modal },
  props: ["playerIndex"],
  computed: {
    ...mapState(["modals", "session"]),
    ...mapState("players", ["players"]),
    targetPlayer() {
      return this.players[this.playerIndex] || null;
    },
    messageReminder() {
      if (!this.targetPlayer || !Array.isArray(this.targetPlayer.reminders)) {
        return null;
      }
      return (
        this.targetPlayer.reminders.find(
          (item) => item && item.role === "storytellerMessage",
        ) || null
      );
    },
    messages() {
      if (!this.messageReminder || !Array.isArray(this.messageReminder.messages)) {
        return [];
      }
      return this.messageReminder.messages;
    },
    canSendMore() {
      return (
        !this.session.isSpectator &&
        !!this.session.sessionId &&
        !this.session.isReview &&
        !!this.targetPlayer &&
        !!this.targetPlayer.id &&
        this.targetPlayer.id !== "host"
      );
    },
  },
  methods: {
    ...mapMutations(["toggleModal"]),
    formatTime(isoString) {
      if (!isoString) return "";
      const date = new Date(isoString);
      if (Number.isNaN(date.getTime())) return "";
      return date.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      });
    },
    updateRemindersWithMessages(nextMessages) {
      if (!this.targetPlayer) return;
      const reminders = Array.isArray(this.targetPlayer.reminders)
        ? [...this.targetPlayer.reminders]
        : [];
      const idx = reminders.findIndex(
        (item) => item && item.role === "storytellerMessage",
      );
      if (!nextMessages.length) {
        if (idx >= 0) {
          reminders.splice(idx, 1);
          this.$store.commit("players/update", {
            player: this.targetPlayer,
            property: "reminders",
            value: reminders,
          });
        }
        if (this.modals.storytellerMessage) {
          this.toggleModal("storytellerMessage");
        }
        return;
      }
      const hasUnread = nextMessages.some((msg) => msg && msg.unread);
      const nextReminder = {
        role: "storytellerMessage",
        name: hasUnread ? "新传信" : "传信",
        imageAlt: hasUnread ? "storytellerMessageUnread" : "storytellerMessage",
        messages: nextMessages,
      };
      if (idx >= 0) {
        reminders.splice(idx, 1, nextReminder);
      } else {
        reminders.unshift(nextReminder);
      }
      this.$store.commit("players/update", {
        player: this.targetPlayer,
        property: "reminders",
        value: reminders,
      });
    },
    deleteMessage(messageId) {
      const nextMessages = this.messages.filter(
        (msg) => msg && msg.id !== messageId,
      );
      this.updateRemindersWithMessages(nextMessages);
    },
    deleteAllMessages() {
      this.updateRemindersWithMessages([]);
    },
    async showInputModal({ inputType, inputModal, inputData }) {
      return new Promise((resolve, reject) => {
        this.$store.commit("session/setInputResolver", resolve);
        this.$store.commit("session/setInputRejecter", reject);
        this.$store.commit("session/setInputType", inputType);
        this.$store.commit("session/setInputModal", inputModal);
        this.$store.commit("session/setInputData", inputData);
        this.$store.commit("toggleModal", "input");
      });
    },
    async sendAnotherMessage() {
      if (!this.canSendMore || !this.targetPlayer) return;
      const input = await this.showInputModal({
        inputType: "storytellerMessage",
        inputModal: "input",
        inputData: {
          name: [
            `请输入要发送给 ${this.playerIndex + 1}号位（${
              this.targetPlayer.name || "未命名"
            }）的传信内容`,
          ],
          length: 1,
          placeholder: [""],
        },
      }).catch(() => null);
      if (input === null) return;
      const text = String(input[0] || "")
        .trim()
        .slice(0, 500);
      if (!text) return;

      const id = `stmsg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const createdAt = new Date().toISOString();
      const nextMessages = [
        { id, text, createdAt, unread: false },
        ...this.messages,
      ];
      this.updateRemindersWithMessages(nextMessages);
      this.$store.commit("session/sendStorytellerMessage", {
        playerId: this.targetPlayer.id,
        index: this.playerIndex,
        id,
        text,
        createdAt,
      });
    },
  },
};
</script>

<style scoped lang="scss">
@import "../../vars.scss";

.message-subtitle {
  margin: 0 0 12px;
  font-size: 0.84em;
  color: rgba(255, 255, 255, 0.72);
  text-align: left;
  line-height: 1.4;
}

.message-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 55vh;
  overflow-y: auto;
  padding-right: 4px;
  text-align: left;
}

.message-card {
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.16);
}

.message-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.message-time {
  font-size: 0.78em;
  color: rgba(255, 255, 255, 0.6);
}

.message-delete-btn {
  padding: 2px 8px;
  border-radius: 4px;
  border: 1px solid rgba(255, 115, 115, 0.55);
  background: rgba(180, 30, 30, 0.28);
  color: #ffd1d1;
  font-size: 0.78em;
  cursor: pointer;

  &:hover {
    background: rgba(200, 40, 40, 0.55);
    color: #fff;
  }
}

.message-body {
  font-size: 0.96em;
  line-height: 1.5;
  color: #fff;
  white-space: pre-wrap;
  word-break: break-word;
}

.message-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}

.action-btn {
  padding: 6px 14px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.3);
  background: rgba(255, 255, 255, 0.12);
  color: #fff;
  font-size: 0.88em;
  cursor: pointer;

  &:hover {
    background: rgba(255, 255, 255, 0.22);
  }

  &.primary {
    border-color: rgba(88, 155, 255, 0.85);
    background: rgba(31, 101, 255, 0.42);

    &:hover {
      background: rgba(31, 101, 255, 0.65);
    }
  }

  &.danger {
    border-color: rgba(255, 100, 100, 0.7);
    background: rgba(180, 28, 28, 0.35);
    color: #ffd6d6;

    &:hover {
      background: rgba(200, 35, 35, 0.6);
      color: #fff;
    }
  }
}
</style>

<style lang="scss">
.modal.storyteller-message-modal {
  width: min(92vw, 520px);
  max-width: 520px;
}
</style>
