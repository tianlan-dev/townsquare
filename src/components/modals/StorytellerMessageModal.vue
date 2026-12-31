<template>
  <Modal
    name="storyteller-message-modal"
    v-if="modals.storytellerMessage && targetPlayer && canDisplayModal"
    @close="closeModal"
  >
    <h3>
      传信 · {{ playerIndex + 1 }}号位（{{ targetPlayer.name || "空座位" }}）
    </h3>
    <p class="message-subtitle">
      {{
        session.isSpectator
          ? "仅你与说书人可见，删减本端记录不影响对方，也不会进入复盘记录"
          : "仅你与该玩家可见，删减本端记录不影响对方，也不会进入复盘记录"
      }}
    </p>

    <!-- 说书人控制与发送区 -->
    <div v-if="!session.isSpectator" class="compose-panel">
      <div class="quota-bar" :class="{ active: seatReplyQuota > 0 }">
        <template v-if="seatReplyQuota > 0">
          <span class="quota-status">
            当前已允许该玩家回复 <strong>{{ seatReplyQuota }}</strong> 次
          </span>
          <button
            type="button"
            class="quota-revoke-btn"
            @click="cancelReplyQuota"
          >
            取消剩余次数
          </button>
        </template>
        <template v-else-if="otherQuotaHolderLabel">
          <span class="quota-status warning">
            当前 {{ otherQuotaHolderLabel }} 还有
            <strong>{{ session.activeReplyQuotaRemaining }}</strong>
            次回复权限；给本座位开放回复将自动取消对方未用完的次数
          </span>
          <button
            type="button"
            class="quota-revoke-btn"
            @click="cancelReplyQuota"
          >
            取消对方次数
          </button>
        </template>
        <template v-else>
          <span class="quota-status muted">当前未开放玩家回复</span>
        </template>
      </div>

      <template v-if="canSendMore">
        <textarea
          v-model="draftText"
          class="compose-textarea"
          rows="3"
          maxlength="500"
          placeholder="输入要发给该玩家的传信内容（仅开放回复次数时可留空）"
          @focus="setTyping(true)"
          @blur="setTyping(false)"
        ></textarea>
        <div class="quota-picker">
          <span class="quota-picker-label">允许对方回复：</span>
          <div class="quota-pills">
            <button
              v-for="count in replyQuotaOptions"
              :key="count"
              type="button"
              class="quota-pill"
              :class="{ selected: selectedReplies === count }"
              @click="selectedReplies = count"
            >
              {{ count === 0 ? "不开放" : `${count} 次` }}
            </button>
          </div>
        </div>
        <div class="compose-submit-row">
          <span class="compose-hint">玩家单条回复上限 100 字</span>
          <button
            type="button"
            class="action-btn primary"
            :disabled="!canSubmitHostCompose"
            @click="submitHostCompose"
          >
            {{ hostSubmitLabel }}
          </button>
        </div>
      </template>
      <p v-else-if="session.isReview" class="compose-disabled-note">
        复盘阶段不可发送新传信或开放回复。
      </p>
      <p v-else class="compose-disabled-note">
        该座位暂无玩家入座，无法发送传信。
      </p>
    </div>

    <!-- 玩家回复区 -->
    <div v-else-if="isOwnSeat && !session.isReview" class="compose-panel">
      <template v-if="session.selfReplyQuota > 0">
        <div class="quota-bar active">
          <span class="quota-status">
            说书人已允许你回复，剩余
            <strong>{{ session.selfReplyQuota }}</strong> 次（单条限 100 字）
          </span>
        </div>
        <p v-if="!session.isStorytellerOnline" class="offline-warning">
          说书人当前离线，暂无法发送回复（不会扣除次数）。
        </p>
        <textarea
          v-model="replyText"
          class="compose-textarea"
          rows="3"
          placeholder="输入回复给说书人的内容（最多 100 字）"
          :disabled="isSendingReply || !session.isStorytellerOnline"
          @focus="setTyping(true)"
          @blur="setTyping(false)"
        ></textarea>
        <div class="compose-submit-row">
          <span
            class="char-counter"
            :class="{ over: replyCharCount > maxPlayerReplyChars }"
          >
            {{ replyCharCount }} / {{ maxPlayerReplyChars }}
          </span>
          <button
            type="button"
            class="action-btn primary"
            :disabled="!canSubmitPlayerReply"
            @click="submitPlayerReply"
          >
            {{ isSendingReply ? "发送中..." : "发送回复" }}
          </button>
        </div>
      </template>
      <div v-else class="quota-bar">
        <span class="quota-status muted">
          当前未开放回复权限，需等待说书人允许后方可回复
        </span>
      </div>
    </div>

    <!-- 传信记录列表（最新在最上） -->
    <div v-if="messages.length" class="message-list">
      <div
        v-for="msg in messages"
        :key="msg.id"
        class="message-card"
        :class="messageSenderClass(msg)"
      >
        <div class="message-meta">
          <div class="message-meta-left">
            <span class="sender-badge" :class="messageSenderClass(msg)">
              {{ messageSenderLabel(msg) }}
            </span>
            <span class="message-time">{{ formatTime(msg.createdAt) }}</span>
          </div>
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
    <div v-else class="message-empty">暂无传信记录</div>

    <div class="message-actions">
      <button
        v-if="messages.length"
        type="button"
        class="action-btn danger"
        @click="deleteAllMessages"
      >
        全部删除
      </button>
      <button type="button" class="action-btn" @click="closeModal">
        关闭
      </button>
    </div>
  </Modal>
</template>

<script>
import Modal from "./Modal";
import { mapMutations, mapState } from "vuex";

const MAX_PLAYER_REPLY_CHARS = 100;

export default {
  components: { Modal },
  props: ["playerIndex"],
  data() {
    return {
      draftText: "",
      selectedReplies: 0,
      replyText: "",
      isSendingReply: false,
      replyQuotaOptions: [0, 1, 2, 3, 5],
      maxPlayerReplyChars: MAX_PLAYER_REPLY_CHARS,
    };
  },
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
      if (
        !this.messageReminder ||
        !Array.isArray(this.messageReminder.messages)
      ) {
        return [];
      }
      return this.messageReminder.messages;
    },
    isOwnSeat() {
      return (
        this.session.isSpectator &&
        !!this.targetPlayer &&
        !!this.targetPlayer.id &&
        this.targetPlayer.id === this.session.playerId
      );
    },
    seatReplyQuota() {
      if (!this.targetPlayer || !this.targetPlayer.id) return 0;
      if (this.session.isSpectator) {
        return this.isOwnSeat ? this.session.selfReplyQuota || 0 : 0;
      }
      return this.session.activeReplyQuotaPlayerId === this.targetPlayer.id
        ? this.session.activeReplyQuotaRemaining || 0
        : 0;
    },
    otherQuotaHolderLabel() {
      if (this.session.isSpectator) return "";
      const holderId = this.session.activeReplyQuotaPlayerId;
      const remaining = this.session.activeReplyQuotaRemaining || 0;
      if (!holderId || remaining <= 0) return "";
      if (this.targetPlayer && this.targetPlayer.id === holderId) return "";
      const idx = this.players.findIndex(
        (player) => player && player.id === holderId,
      );
      if (idx < 0) return "另一位玩家";
      const holder = this.players[idx];
      return `${idx + 1}号位（${holder.name || "未命名"}）`;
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
    canDisplayModal() {
      if (!this.session.isSpectator) return true;
      return (
        !!this.messageReminder ||
        (this.isOwnSeat && (this.session.selfReplyQuota || 0) > 0)
      );
    },
    trimmedDraftText() {
      return String(this.draftText || "")
        .trim()
        .slice(0, 500);
    },
    canSubmitHostCompose() {
      return (
        this.canSendMore &&
        (this.trimmedDraftText.length > 0 || this.selectedReplies > 0)
      );
    },
    hostSubmitLabel() {
      if (this.trimmedDraftText.length > 0 && this.selectedReplies > 0) {
        return `发送传信并允许回复 ${this.selectedReplies} 次`;
      }
      if (this.trimmedDraftText.length > 0) {
        return "发送传信";
      }
      if (this.selectedReplies > 0) {
        return `仅允许回复 ${this.selectedReplies} 次`;
      }
      return "发送传信";
    },
    trimmedReplyText() {
      return String(this.replyText || "").trim();
    },
    replyCharCount() {
      return [...this.trimmedReplyText].length;
    },
    canSubmitPlayerReply() {
      return (
        this.isOwnSeat &&
        !this.session.isReview &&
        this.session.isStorytellerOnline &&
        (this.session.selfReplyQuota || 0) > 0 &&
        !this.isSendingReply &&
        this.replyCharCount > 0 &&
        this.replyCharCount <= this.maxPlayerReplyChars
      );
    },
  },
  watch: {
    "modals.storytellerMessage"(isOpen) {
      if (isOpen && this.targetPlayer) {
        this.$store.commit(
          "session/setActiveMessagePlayerId",
          this.targetPlayer.id || "",
        );
        this.draftText = "";
        this.selectedReplies = 0;
        this.replyText = "";
        this.isSendingReply = false;
      } else {
        this.$store.commit("session/setActiveMessagePlayerId", "");
        this.setTyping(false);
        this.isSendingReply = false;
      }
    },
    targetPlayer(player) {
      if (this.modals.storytellerMessage) {
        this.$store.commit(
          "session/setActiveMessagePlayerId",
          (player && player.id) || "",
        );
      }
    },
    canDisplayModal(canDisplay) {
      if (this.modals.storytellerMessage && !canDisplay) {
        this.closeModal();
      }
    },
    "session.playerMessageResult.seq"() {
      this.isSendingReply = false;
      if (this.session.playerMessageResult.ok) {
        this.replyText = "";
      }
    },
  },
  beforeDestroy() {
    this.$store.commit("session/setActiveMessagePlayerId", "");
    this.setTyping(false);
  },
  methods: {
    ...mapMutations(["toggleModal"]),
    setTyping(value) {
      this.$store.commit("session/setTyping", !!value);
    },
    closeModal() {
      this.setTyping(false);
      this.$store.commit("session/setActiveMessagePlayerId", "");
      if (this.modals.storytellerMessage) {
        this.toggleModal("storytellerMessage");
      }
    },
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
    messageSenderClass(msg) {
      return msg && msg.sender === "player" ? "from-player" : "from-st";
    },
    messageSenderLabel(msg) {
      const isPlayerMsg = msg && msg.sender === "player";
      if (this.session.isSpectator) {
        return isPlayerMsg ? "我" : "说书人";
      }
      if (isPlayerMsg) {
        return `${this.playerIndex + 1}号 · ${
          (this.targetPlayer && this.targetPlayer.name) || "玩家"
        }`;
      }
      return "我（说书人）";
    },
    updateRemindersWithMessages(nextMessages, { keepEmptyIfQuota = true } = {}) {
      if (!this.targetPlayer) return;
      const reminders = Array.isArray(this.targetPlayer.reminders)
        ? [...this.targetPlayer.reminders]
        : [];
      const idx = reminders.findIndex(
        (item) => item && item.role === "storytellerMessage",
      );
      const hasQuota = this.seatReplyQuota > 0;
      if (!nextMessages.length) {
        if (keepEmptyIfQuota && hasQuota) {
          const emptyToken = {
            role: "storytellerMessage",
            name: "可回复",
            imageAlt: "storytellerMessage",
            quotaUnread: false,
            messages: [],
          };
          if (idx >= 0) {
            reminders.splice(idx, 1, emptyToken);
          } else {
            reminders.unshift(emptyToken);
          }
          this.$store.commit("players/update", {
            player: this.targetPlayer,
            property: "reminders",
            value: reminders,
          });
          return;
        }
        if (idx >= 0) {
          reminders.splice(idx, 1);
          this.$store.commit("players/update", {
            player: this.targetPlayer,
            property: "reminders",
            value: reminders,
          });
        }
        if (this.session.isSpectator) {
          this.closeModal();
        }
        return;
      }
      const hasUnread = nextMessages.some((msg) => msg && msg.unread);
      const nextReminder = {
        role: "storytellerMessage",
        name: hasUnread ? "新传信" : "传信",
        imageAlt: hasUnread ? "storytellerMessageUnread" : "storytellerMessage",
        quotaUnread: false,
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
    cancelReplyQuota() {
      if (this.session.isSpectator) return;
      this.$store.commit("session/requestSetReplyQuota", {
        playerId: "",
        quota: 0,
        notify: false,
      });
    },
    submitHostCompose() {
      if (!this.canSubmitHostCompose || !this.targetPlayer) return;
      const text = this.trimmedDraftText;
      const grantReplies = this.selectedReplies;

      if (text) {
        const id = `stmsg-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 8)}`;
        const createdAt = new Date().toISOString();
        const nextMessages = [
          {
            id,
            sender: "storyteller",
            text,
            createdAt,
            unread: false,
          },
          ...this.messages,
        ];
        this.updateRemindersWithMessages(nextMessages);
        this.$store.commit("session/sendStorytellerMessage", {
          playerId: this.targetPlayer.id,
          index: this.playerIndex,
          id,
          text,
          createdAt,
          grantReplies,
        });
      } else if (grantReplies > 0) {
        this.$store.commit("session/requestSetReplyQuota", {
          playerId: this.targetPlayer.id,
          quota: grantReplies,
          notify: true,
        });
      }

      this.draftText = "";
      this.selectedReplies = 0;
    },
    submitPlayerReply() {
      if (!this.canSubmitPlayerReply) return;
      this.isSendingReply = true;
      this.$store.commit("session/sendPlayerMessage", {
        text: this.trimmedReplyText,
      });
    },
  },
};
</script>

<style scoped lang="scss">
@import "../../vars.scss";

.message-subtitle {
  margin: 0 0 10px;
  font-size: 0.82em;
  color: rgba(255, 255, 255, 0.7);
  text-align: left;
  line-height: 1.4;
}

.compose-panel {
  margin-bottom: 12px;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.14);
  text-align: left;
}

.quota-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.05);
  font-size: 0.82em;
  line-height: 1.4;

  &.active {
    background: rgba(255, 196, 87, 0.14);
    border: 1px solid rgba(255, 196, 87, 0.45);
    color: #ffe8b3;
  }

  &:last-child {
    margin-bottom: 0;
  }
}

.quota-status {
  flex: 1;
  min-width: 160px;

  &.warning {
    color: #ffd88a;
  }

  &.muted {
    color: rgba(255, 255, 255, 0.65);
  }
}

.quota-revoke-btn {
  flex-shrink: 0;
  padding: 3px 9px;
  border-radius: 5px;
  border: 1px solid rgba(255, 120, 120, 0.6);
  background: rgba(180, 32, 32, 0.35);
  color: #ffd6d6;
  font-size: 0.92em;
  cursor: pointer;

  &:hover {
    background: rgba(205, 42, 42, 0.6);
    color: #fff;
  }
}

.offline-warning {
  margin: 0 0 8px;
  font-size: 0.82em;
  color: #ffadad;
}

.compose-disabled-note {
  margin: 4px 0 0;
  font-size: 0.84em;
  color: rgba(255, 255, 255, 0.65);
}

.compose-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.25);
  background: rgba(0, 0, 0, 0.38);
  color: #fff;
  font-family: inherit;
  font-size: 0.92em;
  line-height: 1.45;
  resize: vertical;
  min-height: 64px;

  &:focus {
    outline: none;
    border-color: rgba(110, 175, 255, 0.85);
  }

  &:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
}

@media screen and (max-width: 767.98px), (hover: none), (pointer: coarse) {
  .compose-textarea {
    font-size: 16px;
  }
}

.quota-picker {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}

.quota-picker-label {
  font-size: 0.82em;
  color: rgba(255, 255, 255, 0.82);
}

.quota-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.quota-pill {
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.25);
  background: rgba(255, 255, 255, 0.08);
  color: rgba(255, 255, 255, 0.86);
  font-size: 0.8em;
  cursor: pointer;

  &:hover {
    background: rgba(255, 255, 255, 0.18);
  }

  &.selected {
    border-color: rgba(255, 196, 87, 0.9);
    background: rgba(255, 180, 40, 0.28);
    color: #fff3d1;
    font-weight: bold;
  }
}

.compose-submit-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 8px;
}

.compose-hint {
  font-size: 0.78em;
  color: rgba(255, 255, 255, 0.58);
}

.char-counter {
  font-size: 0.82em;
  color: rgba(255, 255, 255, 0.72);

  &.over {
    color: #ff7b7b;
    font-weight: bold;
  }
}

.message-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 42vh;
  overflow-y: auto;
  padding-right: 4px;
  text-align: left;
}

.message-empty {
  padding: 18px 12px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.04);
  color: rgba(255, 255, 255, 0.55);
  font-size: 0.88em;
  text-align: center;
}

.message-card {
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-left: 3px solid rgba(90, 165, 255, 0.85);

  &.from-player {
    background: rgba(255, 196, 87, 0.09);
    border-color: rgba(255, 196, 87, 0.28);
    border-left-color: rgba(255, 196, 87, 0.92);
  }
}

.message-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.message-meta-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.sender-badge {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 0.74em;
  font-weight: bold;
  background: rgba(60, 130, 255, 0.28);
  color: #cbe2ff;

  &.from-player {
    background: rgba(255, 180, 40, 0.28);
    color: #ffe6aa;
  }
}

.message-time {
  font-size: 0.76em;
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
  font-size: 0.95em;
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
  margin-top: 12px;
}

.action-btn {
  padding: 6px 14px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.3);
  background: rgba(255, 255, 255, 0.12);
  color: #fff;
  font-size: 0.88em;
  cursor: pointer;

  &:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.22);
  }

  &:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  &.primary {
    border-color: rgba(88, 155, 255, 0.85);
    background: rgba(31, 101, 255, 0.45);

    &:hover:not(:disabled) {
      background: rgba(31, 101, 255, 0.68);
    }
  }

  &.danger {
    border-color: rgba(255, 100, 100, 0.7);
    background: rgba(180, 28, 28, 0.35);
    color: #ffd6d6;

    &:hover:not(:disabled) {
      background: rgba(200, 35, 35, 0.6);
      color: #fff;
    }
  }
}
</style>

<style lang="scss">
.modal.storyteller-message-modal {
  width: min(92vw, 540px);
  max-width: 540px;
}
</style>
