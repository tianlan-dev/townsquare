<template>
  <Modal
    name="reminder-modal"
    v-if="modals.reminder && players[playerIndex]"
    @close="toggleModal('reminder')"
  >
    <h3>选择一个提醒标记</h3>
    <div v-if="!session.isSpectator" class="expiry-selector">
      <span class="expiry-label">到期提醒：</span>
      <div class="expiry-pills">
        <button
          v-for="opt in expiryOptions"
          :key="opt.value"
          type="button"
          class="expiry-pill"
          :class="{ selected: selectedExpiryRule === opt.value }"
          @click="selectedExpiryRule = opt.value"
        >
          {{ opt.label }}
        </button>
      </div>
    </div>
    <div class="reminder-sections">
      <section class="reminder-section permanent-section">
        <h4 class="section-title">常驻标记</h4>
        <ul class="reminders">
          <li
            v-for="reminder in permanentReminders"
            class="reminder"
            :class="[reminder.role]"
            :key="`permanent-${reminder.role}-${reminder.name}`"
            @click="addReminder(reminder)"
          >
            <span
              class="icon"
              :style="{ backgroundImage: `url(${reminderIconUrl(reminder)})` }"
            ></span>
            <span class="text">{{ reminder.name }}</span>
          </li>
        </ul>
      </section>

      <section
        v-if="roleReminderGroups.length"
        class="reminder-section role-section"
      >
        <h4 class="section-title">角色标记</h4>
        <div
          v-for="group in roleReminderGroups"
          :key="group.team"
          class="reminder-team-group"
          :class="group.team"
        >
          <div class="team-heading">
            <span class="team-dot"></span>
            <span>{{ group.label }}</span>
          </div>
          <ul class="reminders">
            <li
              v-for="(reminder, index) in group.items"
              class="reminder"
              :class="[reminder.role]"
              :key="`${group.team}-${index}-${reminder.role}-${reminder.name}`"
              @click="addReminder(reminder)"
            >
              <span
                class="icon"
                :style="{
                  backgroundImage: `url(${reminderIconUrl(reminder)})`,
                }"
              ></span>
              <span class="text">{{ reminder.name }}</span>
            </li>
          </ul>
        </div>
      </section>
    </div>
  </Modal>
</template>

<script>
import Modal from "./Modal";
import { mapMutations, mapState } from "vuex";
import {
  EXPIRY_OPTIONS,
  buildReminderExpiryMeta,
} from "../../store/storyteller-reminders";

const TEAM_ORDER = [
  "townsfolk",
  "outsider",
  "minion",
  "demon",
  "traveler",
  "fabled",
  "loric",
  "other",
];

const DEFAULT_TEAM_LABELS = {
  townsfolk: "镇民",
  outsider: "外来者",
  minion: "爪牙",
  demon: "恶魔",
  traveler: "旅行者",
  fabled: "传奇角色",
  loric: "奇遇角色",
  other: "其他角色",
};

const normalizeReminderTeam = (team) => {
  const normalized = String(team || "")
    .trim()
    .toLowerCase();
  if (
    normalized === "townsfolk" ||
    normalized === "outsider" ||
    normalized === "minion" ||
    normalized === "demon" ||
    normalized === "fabled" ||
    normalized === "loric"
  ) {
    return normalized;
  }
  if (
    normalized === "traveler" ||
    normalized === "traveller" ||
    normalized === "traveller2"
  ) {
    return "traveler";
  }
  return "other";
};

/**
 * Helper function that maps a reminder name with a role-based object that provides necessary visual data.
 * @param role The role for which the reminder should be generated
 * @return {function(*): {image: string|string[]|string|*, role: *, name: *, imageAlt: string|*, team: string}}
 */
const mapReminder =
  ({ id, image, imageAlt, team }) =>
  (name) => ({
    role: id,
    image,
    imageAlt,
    name,
    team: normalizeReminderTeam(team),
  });

export default {
  components: { Modal },
  props: ["playerIndex"],
  data() {
    return {
      selectedExpiryRule: "auto",
      expiryOptions: EXPIRY_OPTIONS,
    };
  },
  watch: {
    "modals.reminder"(isOpen) {
      if (isOpen) {
        this.selectedExpiryRule = "auto";
      }
    },
  },
  computed: {
    canSendStorytellerMessage() {
      return (
        !this.session.isSpectator &&
        !!this.session.sessionId &&
        !this.session.isReview
      );
    },
    permanentReminders() {
      const items = [];
      if (this.canSendStorytellerMessage) {
        items.push({
          role: "storytellerMessage",
          name: "传信",
          imageAlt: "storytellerMessage",
        });
      }
      items.push(
        { role: "executed", name: "已处决" },
        { role: "good", name: "善良" },
        { role: "evil", name: "邪恶" },
        { role: "custom", name: "自定义" },
      );
      return items;
    },
    roleReminders() {
      let reminders = [];
      const { players, bluffs } = this.$store.state.players;
      this.$store.state.roles.forEach((role) => {
        // add reminders from player roles
        if (players.some((p) => p.role.id === role.id)) {
          if (role.reminders && role.reminders.length)
            reminders = [
              ...reminders,
              ...role.reminders.map(mapReminder(role)),
            ];
        }
        // add reminders from bluff/other roles
        else if (bluffs.some((bluff) => bluff.id === role.id)) {
          if (role.reminders && role.reminders.length)
            reminders = [
              ...reminders,
              ...role.reminders.map(mapReminder(role)),
            ];
        }
        // add global reminders
        if (role.remindersGlobal && role.remindersGlobal.length) {
          reminders = [
            ...reminders,
            ...role.remindersGlobal.map(mapReminder(role)),
          ];
        }
      });
      // add fabled / loric reminders
      this.$store.state.players.fabled.forEach((role) => {
        if (role.reminders && role.reminders.length)
          reminders = [...reminders, ...role.reminders.map(mapReminder(role))];
      });

      // add out of script traveler reminders
      this.$store.state.otherTravelers.forEach((role) => {
        if (players.some((p) => p.role.id === role.id)) {
          if (role.reminders && role.reminders.length)
            reminders = [
              ...reminders,
              ...role.reminders.map(mapReminder(role)),
            ];
        }
      });

      return reminders;
    },
    roleReminderGroups() {
      const grouped = new Map(TEAM_ORDER.map((team) => [team, []]));
      this.roleReminders.forEach((reminder) => {
        const team = grouped.has(reminder.team) ? reminder.team : "other";
        grouped.get(team).push(reminder);
      });
      return TEAM_ORDER.map((team) => ({
        team,
        label:
          (this.teamsNames && this.teamsNames[team]) ||
          DEFAULT_TEAM_LABELS[team],
        items: grouped.get(team),
      })).filter((group) => group.items.length > 0);
    },
    ...mapState(["modals", "grimoire", "session", "teamsNames"]),
    ...mapState("players", ["players"]),
  },
  methods: {
    shouldUseImageUrl(url) {
      if (!url || typeof url !== "string") return false;
      if (url.startsWith("data:") || url.startsWith("blob:")) return true;
      try {
        const parsed = new URL(url, window.location.origin);
        if (parsed.origin === window.location.origin) return true;
        return (
          this.grimoire.isImageOptIn &&
          ["http:", "https:"].includes(parsed.protocol)
        );
      } catch (e) {
        return false;
      }
    },
    reminderIconUrl(reminder) {
      if (this.shouldUseImageUrl(reminder.image)) {
        return reminder.image;
      }
      return require(
        "../../assets/icons/" +
          (reminder.imageAlt || reminder.role.replace(/old1$/, "")) +
          ".png",
      );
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
    async addReminder(reminder) {
      const player = this.$store.state.players.players[this.playerIndex];
      let value;

      if (reminder.role === "storytellerMessage") {
        if (!player || !player.id || player.id === "host") {
          await this.showInputModal({
            inputType: "alert",
            inputModal: "text",
            inputData: {
              name: ["该座位暂无玩家，无法发送传信。"],
            },
          }).catch(() => null);
          return;
        }
        this.$store.commit("toggleModal", "reminder");
        this.$emit("open-message", this.playerIndex);
        return;
      }

      if (reminder.role === "custom") {
        const input = await this.showInputModal({
          inputType: "reminder",
          inputModal: "input",
          inputData: {
            name: ["输入自定义提醒"],
            length: 1,
            placeholder: [""],
          },
        }).catch(() => {
          return null;
        });
        if (input === null) return;

        const name = input[0];
        if (!name) return;
        const expiryMeta = !this.session.isSpectator
          ? buildReminderExpiryMeta({
              reminderName: name,
              reminderRoleId: "custom",
              currentPhaseIndex: this.grimoire.phaseIndex,
              overrideRule: this.selectedExpiryRule,
            })
          : {};
        value = [...player.reminders, { role: "custom", name, ...expiryMeta }];
      } else {
        const baseRoleObject =
          this.$store.state.roles.get(reminder.role) ||
          this.$store.state.otherTravelers.get(reminder.role) ||
          this.$store.state.fabled.get(reminder.role) ||
          this.$store.getters.rolesJSONbyId.get(reminder.role) ||
          null;
        const roleObject =
          (baseRoleObject && baseRoleObject.reminderExpirations
            ? baseRoleObject
            : null) ||
          (baseRoleObject &&
            baseRoleObject.name &&
            this.$store.getters.rolesJSONbyName.get(baseRoleObject.name)) ||
          baseRoleObject;
        const expiryMeta = !this.session.isSpectator
          ? buildReminderExpiryMeta({
              roleObject,
              reminderName: reminder.name,
              reminderRoleId: reminder.role,
              currentPhaseIndex: this.grimoire.phaseIndex,
              overrideRule: this.selectedExpiryRule,
            })
          : {};
        const storedReminder = {
          role: reminder.role,
          name: reminder.name,
          ...expiryMeta,
        };
        if (reminder.image !== undefined) storedReminder.image = reminder.image;
        if (reminder.imageAlt !== undefined)
          storedReminder.imageAlt = reminder.imageAlt;
        value = [...player.reminders, storedReminder];
        this.$store.commit("toggleModal", "reminder");
      }
      this.$store.commit("players/update", {
        player,
        property: "reminders",
        value,
      });
      const stReminders = value
        .filter(
          (item) => item.role !== "custom" && item.role !== "storytellerMessage",
        )
        .map(({ role, name, image, imageAlt }) => ({
          role,
          name,
          ...(image !== undefined ? { image } : {}),
          ...(imageAlt !== undefined ? { imageAlt } : {}),
        }));
      if (
        !this.session.isSpectator &&
        reminder.role !== "custom" &&
        reminder.role !== "storytellerMessage"
      ) {
        this.$store.commit("players/update", {
          player,
          property: "stReminders",
          value: stReminders,
        });
      }
    },
    ...mapMutations(["toggleModal"]),
  },
};
</script>

<style scoped lang="scss">
@import "../../vars.scss";

.expiry-selector {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin: 4px 0 10px;
  padding: 6px 10px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.12);
  text-align: left;
}

.expiry-label {
  font-size: 0.78em;
  color: rgba(255, 255, 255, 0.78);
  white-space: nowrap;
}

.expiry-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.expiry-pill {
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.24);
  background: rgba(255, 255, 255, 0.08);
  color: rgba(255, 255, 255, 0.85);
  font-size: 0.76em;
  cursor: pointer;

  &:hover {
    background: rgba(255, 255, 255, 0.18);
  }

  &.selected {
    border-color: rgba(255, 209, 102, 0.9);
    background: rgba(255, 180, 40, 0.28);
    color: #fff3d1;
    font-weight: bold;
  }
}

.reminder-sections {
  display: flex;
  flex-direction: column;
  gap: 14px;
  text-align: left;
}

.reminder-section {
  padding: 10px 12px;
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.12);
}

.section-title {
  margin: 0 0 8px;
  padding-bottom: 6px;
  font-size: 0.95em;
  font-weight: bold;
  letter-spacing: 1px;
  color: rgba(255, 255, 255, 0.92);
  border-bottom: 1px solid rgba(255, 255, 255, 0.12);
}

.reminder-team-group {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px dashed rgba(255, 255, 255, 0.12);

  &:first-of-type {
    margin-top: 0;
    padding-top: 0;
    border-top: none;
  }

  .team-heading {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 6px;
    font-size: 0.85em;
    font-weight: bold;
    color: rgba(255, 255, 255, 0.86);
  }

  .team-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    flex: 0 0 8px;
    background: #aaa;
  }

  &.townsfolk {
    .team-heading {
      color: lighten($townsfolk, 22%);
    }
    .team-dot {
      background: $townsfolk;
    }
  }

  &.outsider {
    .team-heading {
      color: lighten($outsider, 14%);
    }
    .team-dot {
      background: $outsider;
    }
  }

  &.minion {
    .team-heading {
      color: lighten($minion, 18%);
    }
    .team-dot {
      background: $minion;
    }
  }

  &.demon {
    .team-heading {
      color: lighten($demon, 28%);
    }
    .team-dot {
      background: $demon;
    }
  }

  &.traveler {
    .team-heading {
      color: lighten($traveler, 24%);
    }
    .team-dot {
      background: $traveler;
    }
  }

  &.fabled {
    .team-heading {
      color: $fabled;
    }
    .team-dot {
      background: $fabled;
    }
  }

  &.loric {
    .team-heading {
      color: #6ce8c3;
    }
    .team-dot {
      background: #4ce0b3;
    }
  }
}

ul.reminders {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-start;
  align-items: center;
  gap: 6px;
  margin: 0;
  padding: 2px 0;
  max-width: 100%;
}

ul.reminders .reminder {
  position: relative;
  background: url("../../assets/reminder.png") center center;
  background-size: 100%;
  width: 56px;
  height: 56px;
  max-width: 56px;
  max-height: 56px;
  min-width: 56px;
  min-height: 56px;
  display: flex;
  justify-content: center;
  align-items: center;
  margin: 0;

  border-radius: 50%;
  border: 2px solid black;
  box-shadow: 0 0 8px rgba(0, 0, 0, 0.5);
  cursor: pointer;
  line-height: 100%;
  transition: transform 250ms ease;

  .icon {
    position: absolute;
    top: 0;
    width: 90%;
    height: 90%;
    background-size: 100%;
    background-position: center center;
    background-repeat: no-repeat;
  }

  .text {
    color: black;
    font-size: 66%;
    font-weight: bold;
    text-align: center;
    top: 26%;
    width: 86%;
    line-height: 1;
  }

  &:hover {
    transform: scale(1.12);
  }
}

@media screen and (max-width: 767.98px) {
  .reminder-section {
    padding: 8px 10px;
  }
}

@media screen and (min-width: 768px) {
  ul.reminders {
    gap: 7px;
  }

  ul.reminders .reminder {
    width: 70px;
    height: 70px;
    min-width: 70px;
    min-height: 70px;
    max-width: 70px;
    max-height: 70px;
    border-width: 2px;

    .text {
      font-size: 60%;
    }
  }
}
</style>

<style lang="scss">
@media screen and (min-width: 768px) {
  .modal.reminder-modal {
    width: min(92vw, 960px);
    max-width: 960px;

    ul.reminders {
      max-width: 100%;
    }
  }
}
</style>
