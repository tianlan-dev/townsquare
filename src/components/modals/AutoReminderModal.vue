<template>
  <Modal
    name="auto-reminder-modal"
    v-if="modals.autoReminder && !session.isSpectator && items.length"
    @close="ignoreAllItems"
  >
    <h3>{{ autoReminderAlert.title || "说书人自动提醒" }}</h3>
    <p v-if="autoReminderAlert.subtitle" class="auto-reminder-subtitle">
      {{ autoReminderAlert.subtitle }}
    </p>

    <div class="auto-reminder-list">
      <div
        v-for="item in items"
        :key="item.id"
        class="auto-reminder-card"
        :class="item.category"
      >
        <div class="card-header">
          <span class="category-badge" :class="item.category">
            {{ categoryLabel(item.category) }}
          </span>
        </div>
        <div class="card-body">{{ item.text }}</div>
        <div class="card-actions">
          <button
            v-if="item.actionType && item.actionType !== 'info'"
            type="button"
            class="card-btn primary"
            @click="runItemAction(item, item.actionType)"
          >
            {{ item.actionLabel || "执行" }}
          </button>
          <button
            v-if="item.secondaryActionType"
            type="button"
            class="card-btn"
            @click="runItemAction(item, item.secondaryActionType)"
          >
            {{ item.secondaryActionLabel }}
          </button>
          <button
            type="button"
            class="card-btn muted"
            @click="ignoreItem(item)"
          >
            {{ item.actionType === "info" ? "知道了" : "保留/忽略" }}
          </button>
        </div>
      </div>
    </div>

    <div class="auto-reminder-footer">
      <button
        type="button"
        class="disable-toggle-link"
        @click="disableAutoReminders"
      >
        关闭自动提醒（可在帮助菜单重新开启）
      </button>
      <div class="footer-buttons">
        <button
          v-if="removableItems.length >= 2"
          type="button"
          class="action-btn primary"
          @click="removeAllRemovable"
        >
          一键移除全部标记（{{ removableItems.length }}）
        </button>
        <button
          type="button"
          class="action-btn"
          @click="ignoreAllItems"
        >
          全部忽略
        </button>
      </div>
    </div>
  </Modal>
</template>

<script>
import Modal from "./Modal";
import { mapMutations, mapState } from "vuex";
import { buildReminderExpiryMeta } from "../../store/storyteller-reminders";

const CATEGORY_LABELS = {
  expired: "到期标记",
  phaseCheck: "阶段核对",
  deathTrigger: "死亡触发",
  legacyReminder: "遗留标记",
  threshold: "人数阈值",
};

export default {
  components: { Modal },
  computed: {
    ...mapState(["modals", "session", "grimoire", "autoReminderAlert"]),
    ...mapState("players", ["players"]),
    items() {
      return (this.autoReminderAlert && this.autoReminderAlert.items) || [];
    },
    removableItems() {
      return this.items.filter(
        (item) => item && item.actionType === "removeReminder",
      );
    },
  },
  methods: {
    ...mapMutations([
      "dismissAutoReminderItem",
      "clearAutoReminderAlert",
      "toggleAutoReminders",
    ]),
    categoryLabel(category) {
      return CATEGORY_LABELS[category] || "提醒";
    },
    removeReminderFromPlayer(player, reminderRole, reminderName) {
      if (!player || !Array.isArray(player.reminders)) return;
      const reminders = [...player.reminders];
      const idx = reminders.findIndex(
        (rem) =>
          rem && rem.role === reminderRole && rem.name === reminderName,
      );
      if (idx < 0) return;
      const [removed] = reminders.splice(idx, 1);
      this.$store.commit("players/update", {
        player,
        property: "reminders",
        value: reminders,
      });
      if (
        removed &&
        removed.role !== "custom" &&
        removed.role !== "storytellerMessage" &&
        Array.isArray(player.stReminders)
      ) {
        const stReminders = [...player.stReminders];
        const stIdx = stReminders.findIndex(
          (rem) =>
            rem &&
            rem.role === removed.role &&
            (!rem.name || rem.name === removed.name),
        );
        if (stIdx >= 0) {
          stReminders.splice(stIdx, 1);
          this.$store.commit("players/update", {
            player,
            property: "stReminders",
            value: stReminders,
          });
        }
      }
    },
    markPlayerDead(player) {
      if (!player) return;
      if (!player.isDead) {
        this.$store.commit("players/update", {
          player,
          property: "isDead",
          value: true,
        });
      }
      if (player.isMarked) {
        this.$store.commit("players/update", {
          player,
          property: "isMarked",
          value: false,
        });
      }
      if (player.isVoteless) {
        this.$store.commit("players/update", {
          player,
          property: "isVoteless",
          value: false,
        });
      }
      if (player.isSecretVoteless) {
        this.$store.commit("players/update", {
          player,
          property: "isSecretVoteless",
          value: false,
        });
      }
    },
    addExecutedReminder(player) {
      if (!player) return;
      const reminders = Array.isArray(player.reminders)
        ? [...player.reminders]
        : [];
      if (reminders.some((rem) => rem && rem.role === "executed")) return;
      const expiryMeta = buildReminderExpiryMeta({
        reminderName: "已处决",
        reminderRoleId: "executed",
        currentPhaseIndex: this.grimoire.phaseIndex,
        overrideRule: "auto",
      });
      const nextReminders = [
        ...reminders,
        { role: "executed", name: "已处决", ...expiryMeta },
      ];
      this.$store.commit("players/update", {
        player,
        property: "reminders",
        value: nextReminders,
      });
      const stReminders = Array.isArray(player.stReminders)
        ? [...player.stReminders]
        : [];
      stReminders.push({ role: "executed", name: "已处决" });
      this.$store.commit("players/update", {
        player,
        property: "stReminders",
        value: stReminders,
      });
    },
    runItemAction(item, actionType) {
      if (!item) return;
      const player = this.players[item.seatIndex];
      if (!player) {
        this.dismissAutoReminderItem(item.id);
        return;
      }
      switch (actionType) {
        case "removeReminder":
          this.removeReminderFromPlayer(
            player,
            item.reminderRole,
            item.reminderName,
          );
          break;
        case "markDeadOnly":
          this.markPlayerDead(player);
          break;
        case "markDeadAndRemove":
          this.markPlayerDead(player);
          this.removeReminderFromPlayer(
            player,
            item.reminderRole,
            item.reminderName,
          );
          break;
        case "executeMarked":
          this.markPlayerDead(player);
          this.addExecutedReminder(player);
          if (this.session.markedPlayer === item.seatIndex) {
            this.$store.commit("session/setMarkedPlayer", -1);
          }
          break;
        case "addExecutedOnly":
          this.addExecutedReminder(player);
          if (this.session.markedPlayer === item.seatIndex) {
            this.$store.commit("session/setMarkedPlayer", -1);
          }
          break;
        default:
          break;
      }
      this.dismissAutoReminderItem(item.id);
    },
    removeAllRemovable() {
      const targets = [...this.removableItems];
      targets.forEach((item) => {
        const player = this.players[item.seatIndex];
        if (player) {
          this.removeReminderFromPlayer(
            player,
            item.reminderRole,
            item.reminderName,
          );
        }
        this.dismissAutoReminderItem(item.id);
      });
    },
    acknowledgeExpiredItem(item) {
      if (!item || item.category !== "expired") return;
      const player = this.players[item.seatIndex];
      if (!player || !Array.isArray(player.reminders)) return;
      const reminders = [...player.reminders];
      const idx = reminders.findIndex(
        (rem) =>
          rem &&
          rem.role === item.reminderRole &&
          rem.name === item.reminderName &&
          !rem.expiryAcknowledged,
      );
      if (idx < 0) return;
      reminders.splice(idx, 1, {
        ...reminders[idx],
        expiryAcknowledged: true,
      });
      this.$store.commit("players/update", {
        player,
        property: "reminders",
        value: reminders,
      });
    },
    ignoreItem(item) {
      this.acknowledgeExpiredItem(item);
      this.dismissAutoReminderItem(item.id);
    },
    ignoreAllItems() {
      this.items.forEach((item) => this.acknowledgeExpiredItem(item));
      this.clearAutoReminderAlert();
    },
    disableAutoReminders() {
      this.toggleAutoReminders(false);
      this.ignoreAllItems();
    },
  },
};
</script>

<style scoped lang="scss">
@import "../../vars.scss";

.auto-reminder-subtitle {
  margin: 4px 0 12px;
  font-size: 0.82em;
  color: rgba(255, 255, 255, 0.7);
  text-align: left;
  line-height: 1.4;
}

.auto-reminder-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 54vh;
  overflow-y: auto;
  padding-right: 4px;
  text-align: left;
}

.auto-reminder-card {
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.07);
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-left: 3px solid rgba(110, 175, 255, 0.85);

  &.expired {
    border-left-color: #ffd166;
  }

  &.phaseCheck {
    border-left-color: #ff7b7b;
    background: rgba(255, 95, 95, 0.08);
  }

  &.deathTrigger {
    border-left-color: #c58cff;
    background: rgba(180, 110, 255, 0.09);
  }

  &.legacyReminder {
    border-left-color: #6ce8c3;
  }

  &.threshold {
    border-left-color: #ff9f43;
    background: rgba(255, 159, 67, 0.09);
  }
}

.card-header {
  display: flex;
  align-items: center;
  margin-bottom: 5px;
}

.category-badge {
  display: inline-block;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 0.74em;
  font-weight: bold;
  background: rgba(90, 165, 255, 0.25);
  color: #cbe2ff;

  &.expired {
    background: rgba(255, 209, 102, 0.22);
    color: #ffe8a8;
  }

  &.phaseCheck {
    background: rgba(255, 100, 100, 0.25);
    color: #ffd2d2;
  }

  &.deathTrigger {
    background: rgba(180, 110, 255, 0.25);
    color: #e6d1ff;
  }

  &.legacyReminder {
    background: rgba(80, 220, 180, 0.22);
    color: #c5fff0;
  }

  &.threshold {
    background: rgba(255, 159, 67, 0.24);
    color: #ffe0bd;
  }
}

.card-body {
  font-size: 0.93em;
  line-height: 1.48;
  color: #fff;
  word-break: break-word;
}

.card-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
  margin-top: 8px;
}

.card-btn {
  padding: 4px 10px;
  border-radius: 5px;
  border: 1px solid rgba(255, 255, 255, 0.28);
  background: rgba(255, 255, 255, 0.12);
  color: #fff;
  font-size: 0.8em;
  cursor: pointer;

  &:hover {
    background: rgba(255, 255, 255, 0.22);
  }

  &.primary {
    border-color: rgba(88, 155, 255, 0.85);
    background: rgba(31, 101, 255, 0.45);

    &:hover {
      background: rgba(31, 101, 255, 0.68);
    }
  }

  &.muted {
    background: transparent;
    border-color: rgba(255, 255, 255, 0.2);
    color: rgba(255, 255, 255, 0.72);

    &:hover {
      color: #fff;
      border-color: rgba(255, 255, 255, 0.45);
    }
  }
}

.auto-reminder-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 14px;
  padding-top: 10px;
  border-top: 1px solid rgba(255, 255, 255, 0.14);
}

.disable-toggle-link {
  padding: 0;
  border: none;
  background: transparent;
  color: rgba(255, 255, 255, 0.55);
  font-size: 0.78em;
  cursor: pointer;
  text-decoration: underline;

  &:hover {
    color: rgba(255, 255, 255, 0.88);
  }
}

.footer-buttons {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  margin-left: auto;
}

.action-btn {
  padding: 6px 13px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.3);
  background: rgba(255, 255, 255, 0.12);
  color: #fff;
  font-size: 0.86em;
  cursor: pointer;

  &:hover {
    background: rgba(255, 255, 255, 0.22);
  }

  &.primary {
    border-color: rgba(255, 209, 102, 0.85);
    background: rgba(255, 180, 40, 0.3);
    color: #fff3d1;

    &:hover {
      background: rgba(255, 180, 40, 0.5);
      color: #fff;
    }
  }
}
</style>

<style lang="scss">
.modal.auto-reminder-modal {
  width: min(92vw, 540px);
  max-width: 540px;
}
</style>
