<template>
  <li :style="zoom" :class="{ 'menu-open': isMenuOpen }">
    <button
      v-if="!session.isSpectator"
      type="button"
      class="death-toggle"
      :class="{ dead: player.isDead }"
      :title="player.isDead ? '复活玩家' : '标记死亡'"
      @click="toggleStatus"
    >
      <font-awesome-icon :icon="player.isDead ? 'heartbeat' : 'skull'" />
    </button>

    <div
      ref="player"
      class="player"
      :class="[
        {
          dead: player.isDead,
          marked: session.markedPlayer === index,
          'no-vote': player.isVoteless,
          'vote-yes': session.votes[index],
          'vote-lock': voteLocked,
          'vote-own': isOwnVoteVisible,
          'vote-self': canSelfVote,
          'vote-unknown': isVoteUnknown,
          'voting-turn': isCurrentVoter,
          'vacant-seat-cta': isVacantSeatPromptActive,
        },
        player.role.team,
      ]"
    >
      <div class="shroud"></div>
      <div class="life"></div>
      <div v-if="player.id" class="avatar">
        <img :src="avatarSrc(player.image)" :class="{ on: player.role.id }" />
      </div>

      <div class="night-order current" v-if="currentNightOrder">
        <em>{{ currentNightOrder }}</em>
      </div>

      <Token
        class="seat-token"
        v-mobile-long-press-role="playerRoleInfo"
        :role="playerRoleInfo"
        :id="player.id"
        :image="player.image"
        @set-role="handleTokenClick"
      />
      <button
        v-if="isVoteTokenActive"
        type="button"
        class="vote-token-hitbox"
        title="切换投票选择"
        @click.stop="vote()"
      ></button>
      <div
        v-if="isVoteReadyEligible"
        class="vote-ready-status"
        :class="{ ready: isVoteReady }"
      >
        {{ isVoteReady ? "已准备" : "未准备" }}
      </div>

      <!-- Overlay icons -->
      <div class="overlay">
        <transition-group
          name="vote"
          tag="div"
          class="overlay"
          appear
          v-show="!!session.votes[index] && session.votes[index] > 1"
        >
          <font-awesome-icon
            v-for="(n, id) in session.votes[index]"
            :key="n"
            :style="{ transform: getVoteTransform(id, session.votes[index]) }"
            icon="hand-paper"
            class="vote"
            title="Hand UP"
            @click="vote()"
          />
        </transition-group>
        <font-awesome-icon
          v-show="!session.votes[index] || session.votes[index] <= 1"
          icon="hand-paper"
          class="vote"
          title="Hand UP"
          @click="vote()"
        />
        <font-awesome-icon
          icon="times"
          class="vote"
          title="Hand DOWN"
          @click="vote()"
        />
        <font-awesome-icon
          icon="question"
          class="vote vote-question"
          title="Vote hidden"
        />
        <font-awesome-icon
          icon="times-circle"
          class="cancel"
          title="Cancel"
          @click="cancel()"
        />
        <font-awesome-icon
          icon="exchange-alt"
          class="swap"
          @click="swapPlayer(player)"
          title="Swap seats with this player"
        />
        <font-awesome-icon
          icon="theater-masks"
          class="swap-role"
          @click="swapRole(player)"
          title="与此座位交换角色"
        />
        <font-awesome-icon
          icon="redo-alt"
          class="move"
          @click="movePlayer(player)"
          title="Move player to this seat"
        />
        <font-awesome-icon
          icon="hand-point-right"
          class="nominate"
          :class="{ warning: nominationTargetWarning }"
          @click="nominatePlayer(player)"
          title="Nominate this player"
        />
        <div v-if="isVacantSeatPromptActive" class="sit-prompt">
          <font-awesome-icon icon="chair" />
          <span>坐下</span>
        </div>
        <div
          v-if="!player.id && !session.isSpectator && grimoire.isShowVacant"
          class="sitDown"
          :style="font"
        >
          <font-awesome-icon
            icon="chair"
            style="position: relative; top: 50%"
          />
          空位
        </div>
      </div>

      <!-- Role specific icons -->
      <template v-if="player.id">
        <font-awesome-icon
          v-if="!player.isAllowRole"
          id="slash"
          icon="slash"
          class="designated-role"
        />
        <font-awesome-icon
          v-if="player.isWraith"
          :icon="['custom', 'wraith']"
          class="designated-role"
          :class="{ 'is-using-wraith': player.isUsingWraith }"
          @click="toggleAllowRole()"
        />
      </template>

      <!-- Claimed seat icon -->
      <font-awesome-icon
        icon="chair"
        v-if="player.id && session.sessionId"
        class="seat"
        :class="{
          highlight:
            session.isRolesDistributed ||
            session.isTypesDistributed ||
            session.isEvilInfoDistributed,
        }"
      />

      <!-- Ghost vote icon -->
      <font-awesome-icon
        icon="vote-yea"
        :class="
          session.sessionId && player.isSecretVoteless && !session.isSpectator
            ? 'secret-no-vote'
            : 'has-vote'
        "
        v-if="player.isDead && !player.isVoteless"
        @click="toggleVote()"
        title="Ghost vote"
      />

      <!-- Multiple votes -->
      <div>
        <font-awesome-icon
          v-if="!player.isDead && player.votes > 1 && !player.isVoteless"
          icon="hand-paper"
          class="has-vote"
        />

        <span
          v-if="player.votes > 1 && !player.isVoteless"
          class="multiple-votes"
          @click="toggleVote()"
          >&nbsp;{{ player.votes }}
        </span>
      </div>

      <!-- On block icon -->
      <div class="marked">
        <font-awesome-icon icon="skull" />
      </div>
      <div
        class="name"
        @click.stop="checkOverTop()"
        :class="{ active: isMenuOpen }"
      >
        <span
          v-if="!session.isSpectator && player.id && session.sessionId"
          class="online-dot"
          :class="{ online: isPlayerOnline }"
          :title="
            isPlayerOnline
              ? '在线'
              : '离线（锁屏或断线，重连后将自动补发未收到的信息）'
          "
        ></span>
        <span>{{
          index + 1
        }}.{{
          player.name || (isVacantSeatPromptActive ? "点击坐下" : "空座位")
        }}</span>
      </div>

      <transition name="fold">
        <ul
          class="menu"
          ref="playerMenu"
          v-if="isMenuOpen"
          :style="[
            playerMenuAdjustment,
            {
              '--before':
                (menuTop < 0 ? Math.round(menuNewTop - menuTop) + 5 : 5) + 'px',
            },
          ]"
        >
          <template v-if="!session.isSpectator">
            <li @click="changeName">
              <font-awesome-icon icon="user-edit" />改名
            </li>
            <li @click="movePlayer()" :class="{ disabled: session.lockedVote }">
              <font-awesome-icon icon="redo-alt" />
              移动玩家
            </li>
            <li @click="swapPlayer()" :class="{ disabled: session.lockedVote }">
              <font-awesome-icon icon="exchange-alt" />
              交换座位
            </li>
            <li @click="swapRole()" :class="{ disabled: session.isReview }">
              <font-awesome-icon icon="theater-masks" />
              交换角色
            </li>
            <li @click="removePlayer" :class="{ disabled: session.lockedVote }">
              <font-awesome-icon icon="times-circle" />
              移除座位
            </li>
            <li
              @click="emptyPlayer()"
              v-if="player.id && player.id != 'host' && session.sessionId"
            >
              <font-awesome-icon icon="chair" />
              踢出游戏
            </li>
            <template v-if="!session.nomination">
              <li
                v-if="phaseInfo.isDay"
                @click="nominatePlayer()"
                :class="{ warning: nominationMenuWarning }"
              >
                <font-awesome-icon icon="hand-point-right" />
                提名
              </li>
              <li
                v-if="phaseInfo.isDay && hasNominatedToday"
                @click="clearNominatedByPlayer"
              >
                <font-awesome-icon icon="eraser" />
                清除已提名
              </li>
              <li
                v-if="phaseInfo.isDay && hasBeenNominatedToday"
                @click="clearNominatedPlayer"
              >
                <font-awesome-icon icon="eraser" />
                清除已被提名
              </li>
            </template>
            <li @click="addVote(player)">
              <font-awesome-icon icon="plus" prefix="fa" />
              增加票数
            </li>
            <li v-if="player.votes > 1" @click="subtractVote(player)">
              <font-awesome-icon icon="minus" prefix="fa" />
              减少票数
            </li>
            <li
              v-if="
                player.id &&
                player.id !== 'host' &&
                session.sessionId &&
                !session.isReview
              "
              @click="sendSeatRole"
            >
              <font-awesome-icon icon="address-card" />
              单独发送角色
            </li>
            <li v-if="session.sessionId" @click="sendSeatTypeInfo">
              <font-awesome-icon icon="users" />
              发送该座位阵营信息
            </li>
            <li
              v-if="player.id && player.id !== 'host' && session.sessionId"
              @click="clearAvatar"
            >
              <font-awesome-icon icon="image" />
              清除头像
            </li>
          </template>
          <li
            @click="claimSeat"
            v-if="session.isSpectator && session.isStorytellerOnline"
            :class="{
              disabled: player.id && player.id !== session.playerId,
            }"
          >
            <font-awesome-icon icon="chair" />
            <template v-if="!player.id"> 坐下 </template>
            <template v-else-if="player.id === session.playerId">
              起立
            </template>
            <template v-else> 有人</template>
          </li>
        </ul>
      </transition>
    </div>

    <template v-if="reminders">
      <div
        class="reminder"
        :key="`${reminderIndex}-${reminder.role}-${reminder.name}`"
        v-for="(reminder, reminderIndex) in reminders"
        :class="[
          reminder.role,
          {
            'message-unread': isUnreadMessageReminder(reminder),
            'armed-delete': armedReminderIndex === reminderIndex,
          },
        ]"
        @click.stop="handleReminderClick(reminder, reminderIndex)"
      >
        <span
          class="icon"
          :style="{
            backgroundImage: `url(${
              shouldUseImageUrl(reminder.image)
                ? reminder.image
                : require(
                    '../assets/icons/' +
                      (reminder.imageAlt ||
                        reminder.role.replace(/old1$/, '')) +
                      '.png',
                  )
            })`,
          }"
        ></span>
        <span class="text">{{ reminder.name }}</span>
        <span
          v-if="unreadMessageCount(reminder) > 0"
          class="reminder-unread-badge"
          >{{ unreadMessageCount(reminder) }}</span
        >
      </div>
    </template>
    <div
      v-if="!session.isSpectator || !session.isReview"
      class="reminder add"
      @click="$emit('trigger', ['openReminderModal'])"
    >
      <span class="icon"></span>
    </div>
    <div class="reminderHoverTarget"></div>
  </li>
</template>

<script>
import Token from "./Token";
import { mapGetters, mapState } from "vuex";
import { DEFAULT_PLAYER_AVATARS } from "../playerAvatars";
import { evaluatePlayerDeathAlerts } from "../store/storyteller-reminders";
// import Vue from "vue";

export default {
  components: {
    Token,
  },
  props: {
    player: {
      type: Object,
      required: true,
    },
    isActiveMenu: {
      type: Boolean,
      default: false,
    },
    isSelectingNominee: {
      type: Boolean,
      default: false,
    },
  },
  computed: {
    ...mapState("players", ["players"]),
    ...mapState(["grimoire", "session"]),
    ...mapGetters({ nightOrder: "players/nightOrder", phaseInfo: "phaseInfo" }),
    index: function () {
      return this.players.indexOf(this.player);
    },
    nightOrderEntry() {
      return this.nightOrder.get(this.player) || {};
    },
    currentNightType() {
      if (!this.phaseInfo.isNight) return "";
      return this.phaseInfo.isFirstNight ? "first" : "other";
    },
    currentNightOrder() {
      if (!this.currentNightType) return 0;
      return this.nightOrderEntry[this.currentNightType] || 0;
    },
    currentNightReminder() {
      if (this.currentNightType === "first") {
        return this.player.role.firstNightReminder;
      }
      if (this.currentNightType === "other") {
        return this.player.role.otherNightReminder;
      }
      return "";
    },
    playerRoleInfo() {
      const sections = [];
      if (this.player.role.ability) {
        sections.push({
          label: "",
          text: this.player.role.ability,
        });
      }
      if (this.currentNightReminder) {
        sections.push({
          label: this.currentNightType === "first" ? "首夜提示" : "其他夜提示",
          text: this.currentNightReminder,
        });
      }
      return {
        ...this.player.role,
        ability: sections.length
          ? sections.map(({ text }) => text).join("\n")
          : this.player.role.ability,
        tooltipSections: sections,
      };
    },
    isExileNomination: function () {
      const session = this.session;
      if (!session.nomination) return false;
      const nominee = this.players[session.nomination[1]];
      return !!(nominee && nominee.role && nominee.role.team === "traveler");
    },
    canParticipateInVote: function () {
      if (this.isExileNomination) return true;
      return (
        !this.player.isDead ||
        (!this.player.isVoteless && !this.player.isSecretVoteless)
      );
    },
    voteLocked: function () {
      const session = this.session;
      const players = this.players.length;
      if (!session.nomination) return false;
      if (!this.canParticipateInVote) return false;
      const indexAdjusted =
        (this.index - 1 + players - session.nomination[1]) % players;
      return indexAdjusted < session.lockedVote - 1;
    },
    isCurrentVoter: function () {
      const session = this.session;
      const players = this.players.length;
      if (!session.nomination || !session.isVoteInProgress) return false;
      if (session.lockedVote < 1 || session.lockedVote > players) return false;
      if (!this.canParticipateInVote) return false;
      const indexAdjusted =
        (this.index - 1 + players - session.nomination[1]) % players;
      return indexAdjusted === session.lockedVote - 1;
    },
    canSelfVote: function () {
      const session = this.session;
      if (!session.isSpectator) return false;
      if (!session.isStorytellerOnline) return false;
      if (this.player.id !== session.playerId) return false;
      return this.isCurrentVoter;
    },
    isVoteReadyEligible: function () {
      return (
        this.session.voteReadyStatus === "waiting" &&
        this.session.voteReadyEligibleSeats.includes(this.index)
      );
    },
    isVoteReady: function () {
      return this.session.voteReadySeats.includes(this.index);
    },
    isVoteTokenActive: function () {
      if (!this.phaseInfo.isDay) return false;
      if (!this.session.nomination) return false;
      // 玩家在中央弹窗明确二选一投票，避免误点座位图标；说书人可点击已决定的座位修正票型
      if (this.session.isSpectator) return false;
      return this.voteLocked;
    },
    nominationKey: function () {
      return this.player && this.player.id
        ? `player:${this.player.id}`
        : `seat:${this.index + 1}`;
    },
    nominationDayKey: function () {
      return String(this.phaseInfo.day);
    },
    hasNominatedToday: function () {
      const nominations =
        this.session.nominationNominatorsByDay[this.nominationDayKey] || [];
      return nominations.includes(this.nominationKey);
    },
    hasBeenNominatedToday: function () {
      const nominations =
        this.session.nominationNomineesByDay[this.nominationDayKey] || [];
      return nominations.includes(this.nominationKey);
    },
    nominationMenuWarning: function () {
      return this.player.isDead || this.hasNominatedToday;
    },
    nominationTargetWarning: function () {
      return this.isSelectingNominee && this.hasBeenNominatedToday;
    },
    isOwnVoteVisible: function () {
      const session = this.session;
      if (!session.isSpectator) return false;
      if (!session.isSecretVote || !session.nomination) return false;
      if (!session.isVoteInProgress) return false;
      if (!this.voteLocked) return false;
      if (this.player.id !== session.playerId) return false;
      return !this.isExileNomination;
    },
    isVoteUnknown: function () {
      const session = this.session;
      if (!session.isSpectator) return false;
      if (!session.isSecretVote || !session.nomination) return false;
      if (!session.isVoteInProgress) return false;
      if (!this.voteLocked) return false;
      if (this.player.id === session.playerId) return false;
      return !this.isExileNomination;
    },
    zoom: function () {
      const unit = this.windowWidth > this.windowHeight ? "vh" : "vw";
      // var ratio = {};
      if (this.players.length < 7) {
        return { width: 18 + this.grimoire.zoom + unit };
      } else if (this.players.length <= 10) {
        return { width: 16 + this.grimoire.zoom + unit };
      } else if (this.players.length <= 15) {
        return { width: 14 + this.grimoire.zoom + unit };
      } else {
        return { width: 12 + this.grimoire.zoom + unit };
      }
    },
    font: function () {
      const width = this.windowWidth;
      const height = this.windowHeight;
      const referenceWidth = 1080;
      return (
        "font-size: " +
        ((this.grimoire.zoom + 20) * Math.min(width, height)) / referenceWidth +
        "px"
      );
    },
    playerMenuAdjustment() {
      if (!this.menuTop) return null;
      if (this.menuTop === 0) return null;
      const position = {
        top: "0px",
        height: this.menuHeight + "px",
      };
      return position;
    },
    reminders() {
      const reminders = !this.session.isSpectator
        ? this.player.reminders
        : this.session.isReview
        ? this.player.stReminders
        : this.player.reminders;
      return reminders;
    },
    isPlayerOnline() {
      if (this.session.isSpectator || !this.player.id || !this.session.sessionId)
        return false;
      return (this.session.onlinePlayerIds || []).includes(this.player.id);
    },
    isVacantSeatPromptActive() {
      return (
        this.session.isSpectator &&
        !!this.session.sessionId &&
        this.session.isStorytellerOnline &&
        this.session.claimedSeat === -1 &&
        !this.player.id
      );
    },
  },
  data() {
    return {
      isMenuOpen: false,
      isSwap: false,
      windowWidth: window.innerWidth,
      windowHeight: window.innerHeight,
      menuTop: null,
      menuHeight: null,
      menuNewTop: null,
      votes: 0,
      armedReminderIndex: -1,
    };
  },
  mounted() {
    window.addEventListener("resize", this.handleResize);
    document.addEventListener("click", this.clearArmedReminder);
    window.addEventListener(
      "townsquare-clear-armed-reminder",
      this.onExternalClearArmedReminder,
    );
  },
  beforeDestroy() {
    window.removeEventListener("resize", this.handleResize);
    document.removeEventListener("click", this.clearArmedReminder);
    window.removeEventListener(
      "townsquare-clear-armed-reminder",
      this.onExternalClearArmedReminder,
    );
  },
  watch: {
    isMenuOpen: {
      handler(val) {
        if (!val) {
          this.menuTop = null;
          this.menuHeight = null;
        }
      },
      immediate: true,
    },
    isActiveMenu(value) {
      if (!value && this.isMenuOpen) {
        this.isMenuOpen = false;
      }
    },
    "player.id": {
      handler() {
        this.clearArmedReminder();
        this.$nextTick(() => {
          this.resize();
        });
      },
    },
    "reminders.length"() {
      this.clearArmedReminder();
    },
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
    avatarSrc(image) {
      const value = String(image || DEFAULT_PLAYER_AVATARS.female);
      if (value.startsWith("data:") || value.startsWith("blob:")) return value;
      // 只接受本站路径，// 或 /\ 开头会被浏览器当成外站地址。
      if (/^\/(?![/\\])/.test(value)) return value;
      if (/^https?:/i.test(value) && this.shouldUseImageUrl(value)) {
        return value;
      }
      const filename = value.split("/").pop();
      return `/avatars/${filename}`;
    },
    handleTokenClick() {
      if (this.isVoteTokenActive) {
        this.vote();
        return;
      }
      if (this.isVacantSeatPromptActive) {
        this.confirmAndClaimSeat();
        return;
      }
      this.clickSetRole();
    },
    async confirmAndClaimSeat() {
      if (!this.isVacantSeatPromptActive) return;
      const confirm = await this.showInputModal({
        inputType: "confirm",
        inputModal: "confirm",
        inputData: {
          name: [`确定要坐到 ${this.index + 1} 号位吗？`],
        },
      }).catch(() => null);
      if (confirm === true && this.isVacantSeatPromptActive) {
        this.claimSeat();
      }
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
    handleResize() {
      this.windowWidth = window.innerWidth;
      this.windowHeight = window.innerHeight;
    },
    getVoteTransform(index, totalVotes, scaleValue = 1) {
      const offsetX = 20; // Horizontal offset per icon
      const offsetY = 0; // Vertical offset per icon

      // Calculate the total shift for the entire group to keep it centered
      const totalShiftX = ((totalVotes - 1) * offsetX) / 2;
      const totalShiftY = ((totalVotes - 1) * offsetY) / 2;

      // Calculate the specific offset for the current icon
      const iconShiftX = index * offsetX - totalShiftX;
      const iconShiftY = index * offsetY - totalShiftY;

      return `translate(${iconShiftX}px, ${iconShiftY}px) scale(${scaleValue})`;
    },
    clickSetRole() {
      if (!this.session.isSpectator || !this.session.isReview)
        this.$emit("trigger", ["openRoleModal"]);
    },
    toggleStatus() {
      const wasDead = !!this.player.isDead;
      const previousAliveCount = this.players.filter(
        (p) => p && !p.isDead,
      ).length;
      const previousAliveNonTravelerCount = this.players.filter(
        (p) => p && !p.isDead && (!p.role || p.role.team !== "traveler"),
      ).length;

      if (this.grimoire.isPublic) {
        if (!this.player.isDead) {
          this.updatePlayer("isDead", true);
          if (this.player.isMarked) {
            this.updatePlayer("isMarked", false);
          }
        } else if (this.player.isVoteless) {
          this.updatePlayer("isVoteless", false);
          this.updatePlayer("isDead", false);
        } else {
          this.updatePlayer("isVoteless", true);
        }
      } else {
        this.updatePlayer("isDead", !this.player.isDead);
        if (this.player.isMarked) {
          this.updatePlayer("isMarked", false);
        }
        if (this.player.isVoteless) {
          this.updatePlayer("isVoteless", false);
        }
        if (this.player.isSecretVoteless) {
          this.updatePlayer("isSecretVoteless", false);
          this.updatePlayer("isVoteless", false);
        }
      }

      if (!wasDead && this.player.isDead && !this.session.isSpectator) {
        const alert = evaluatePlayerDeathAlerts({
          state: this.$store.state,
          playerIndex: this.index,
          previousAliveCount,
          previousAliveNonTravelerCount,
        });
        if (alert) {
          this.$store.commit("openAutoReminderAlert", alert);
        }
      }
    },
    toggleVote() {
      if (!this.player.isDead) return;
      if (this.session.isSecretVote && !this.player.isSecretVoteless) {
        this.updatePlayer("isSecretVoteless", true);
      } else {
        this.updatePlayer("isVoteless", true);
      }
    },
    toggleAllowRole() {
      if (this.session.isSpectator) return;
      this.updatePlayer("isAllowRole", !this.player.isAllowRole, true);
    },
    async changeName() {
      if (this.session.isSpectator) return;

      const input = await this.showInputModal({
        inputType: "changeNameSt",
        inputModal: "input",
        inputData: {
          name: ["请输入玩家昵称"],
          length: 1,
          placeholder: [""],
        },
      }).catch(() => {
        return null;
      });
      if (input === null) return;

      const name = input[0];
      this.updatePlayer("name", name, true);
    },
    unreadMessageCount(reminder) {
      if (
        !reminder ||
        reminder.role !== "storytellerMessage" ||
        !Array.isArray(reminder.messages)
      ) {
        return 0;
      }
      return reminder.messages.filter((msg) => msg && msg.unread).length;
    },
    isUnreadMessageReminder(reminder) {
      return (
        this.unreadMessageCount(reminder) > 0 ||
        !!(
          reminder &&
          reminder.role === "storytellerMessage" &&
          reminder.quotaUnread
        )
      );
    },
    isTouchDevice() {
      return (
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(hover: none), (pointer: coarse)").matches
      );
    },
    clearArmedReminder() {
      if (this.armedReminderIndex !== -1) {
        this.armedReminderIndex = -1;
      }
    },
    onExternalClearArmedReminder(event) {
      const detail = (event && event.detail) || {};
      if (detail.playerIndex !== this.index) {
        this.clearArmedReminder();
      }
    },
    handleReminderClick(reminder, reminderIndex) {
      if (reminder && reminder.role === "storytellerMessage") {
        this.clearArmedReminder();
        this.$emit("trigger", ["openStorytellerMessageModal"]);
        return;
      }
      if (this.session.isReview && this.session.isSpectator) return;
      if (this.isTouchDevice()) {
        if (this.armedReminderIndex !== reminderIndex) {
          this.armedReminderIndex = reminderIndex;
          window.dispatchEvent(
            new CustomEvent("townsquare-clear-armed-reminder", {
              detail: { playerIndex: this.index, reminderIndex },
            }),
          );
          return;
        }
        this.clearArmedReminder();
      }
      this.removeReminder(reminder);
    },
    removeReminder(reminder) {
      if (this.session.isReview && this.session.isSpectator) return;
      const reminders = [...this.player.reminders];
      reminders.splice(this.player.reminders.indexOf(reminder), 1);
      this.updatePlayer("reminders", reminders, true);
      if (!this.session.isSpectator && reminder.role != "custom") {
        const stReminders = [...this.player.stReminders];
        const index = stReminders.findIndex(
          (stReminder) => stReminder.role === reminder.role,
        );
        if (index === -1) return;
        stReminders.splice(index, 1);
        this.updatePlayer("stReminders", stReminders, true);
      }
    },
    async checkOverTop(toggle = true) {
      if (toggle && this.isVacantSeatPromptActive) {
        this.confirmAndClaimSeat();
        return;
      }
      if (toggle) this.isMenuOpen = !this.isMenuOpen;
      if (!this.isMenuOpen) return;
      this.$emit("menu-open");

      await this.$nextTick();
      const position = this.$refs.playerMenu.getBoundingClientRect();
      const top = position.top < 0 ? Math.floor(position.top) : 0;
      this.menuTop = top;
      this.menuHeight = Math.ceil(Math.abs(position.height));

      await this.$nextTick();
      this.menuNewTop = this.$refs.playerMenu.getBoundingClientRect().top;
    },
    resize() {
      if (!this.isMenuOpen) return;

      this.menuTop = null;
      this.menuHeight = null;
      this.menuNewTop = null;
      this.checkOverTop(false);
    },
    updatePlayer(property, value, closeMenu = false) {
      const isLocalReminder =
        property === "reminders" || property === "stReminders";
      if (
        this.session.isSpectator &&
        !this.session.isStorytellerOnline &&
        !isLocalReminder
      )
        return;
      if (this.session.isSpectator && !isLocalReminder) return;
      this.$store.commit("players/update", {
        player: this.player,
        property,
        value,
      });
      if (closeMenu) {
        this.isMenuOpen = false;
      }
    },
    emptyPlayer() {
      this.$store.commit("players/empty", {
        player: this.player,
        id: this.player.id,
      });
    },
    clearAvatar() {
      if (this.session.isSpectator) return;
      this.isMenuOpen = false;
      this.$emit("trigger", ["clearPlayerAvatar"]);
    },
    sendSeatRole() {
      if (this.session.isSpectator) return;
      this.isMenuOpen = false;
      this.$emit("trigger", ["sendSeatRole"]);
    },
    sendSeatTypeInfo() {
      if (this.session.isSpectator) return;
      this.isMenuOpen = false;
      this.$emit("trigger", ["sendSeatTypeInfo"]);
    },
    async removePlayer() {
      this.isMenuOpen = false;

      const confirm = await this.showInputModal({
        inputType: "confirm",
        inputModal: "confirm",
        inputData: {
          name: ["确定要移除该座位吗？"],
          length: 1,
          placeholder: [""],
        },
      }).catch(() => {
        return null;
      });
      if (confirm === null) return;

      if (confirm === true) {
        if (this.player.id) this.emptyPlayer();
        this.$emit("trigger", ["removePlayer"]);
      }
    },
    swapPlayer(player) {
      this.isMenuOpen = false;
      this.$emit("trigger", ["swapPlayer", player]);
    },
    swapRole(player) {
      this.isMenuOpen = false;
      this.$emit("trigger", ["swapRole", player]);
    },
    movePlayer(player) {
      this.isMenuOpen = false;
      this.$emit("trigger", ["movePlayer", player]);
    },
    nominatePlayer(player) {
      this.isMenuOpen = false;
      this.$emit("trigger", ["nominatePlayer", player]);
    },
    clearNominatedByPlayer() {
      this.isMenuOpen = false;
      this.$emit("trigger", ["clearNominatedByPlayer"]);
    },
    clearNominatedPlayer() {
      this.isMenuOpen = false;
      this.$emit("trigger", ["clearNominatedPlayer"]);
    },
    cancel() {
      this.$emit("trigger", ["cancel"]);
    },
    claimSeat() {
      this.isMenuOpen = false;
      this.$emit("trigger", ["claimSeat"]);
    },
    /**
     * Allow the ST to override a locked vote.
     */
    vote() {
      if (this.session.isSpectator) return;
      if (!this.voteLocked) return;
      const voteWeight = this.isExileNomination
        ? 1
        : Math.max(1, Number(this.player.votes) || 1);
      this.$store.commit("session/voteSync", [
        this.index,
        this.session.votes[this.index] > 0 ? 0 : voteWeight,
      ]);
    },
    addVote(player) {
      if (this.session.isSpectator) return;
      this.$emit("trigger", ["addVote", player]);
      this.resize();
    },
    subtractVote(player) {
      if (this.session.isSpectator) return;
      this.$emit("trigger", ["subtractVote", player]);
      this.resize();
    },
  },
};
</script>

<style lang="scss">
@import "../vars.scss";

.fold-enter-active,
.fold-leave-active {
  transition: transform 250ms ease-in-out;
  transform-origin: left center;
  transform: perspective(200px);
}
.fold-enter,
.fold-leave-to {
  transform: perspective(200px) rotateY(90deg);
}

/***** Player token *****/
.circle .death-toggle {
  position: absolute;
  left: 0;
  top: -12%;
  width: 34%;
  height: 0;
  padding: 0 0 34%;
  margin-left: -17%;
  border-radius: 50%;
  border: 2px solid black;
  background: rgba(0, 0, 0, 0.75);
  color: #eee;
  box-shadow: 0 0 8px rgba(0, 0, 0, 0.55);
  cursor: pointer;
  pointer-events: auto;
  z-index: 3;
  opacity: 0;
  transition:
    opacity 200ms,
    background 200ms,
    color 200ms;

  svg {
    position: absolute;
    inset: 22%;
    width: 56%;
    height: 56%;
    margin: 0;
  }

  &:hover,
  &.dead {
    opacity: 1;
  }

  &.dead {
    background: #111;
    color: #d23a3a;
  }
}

.circle li:hover .death-toggle {
  opacity: 1;
}

.circle .player {
  margin-bottom: 10px;

  &:before {
    content: " ";
    display: block;
    padding-top: 100%;
  }

  .shroud {
    top: 0;
    left: 0;
    position: absolute;
    width: 100%;
    height: 45%;
    pointer-events: none;
    transform: rotateX(0deg);
    transform-origin: top center;
    transition: transform 200ms ease-in-out;
    z-index: 2;
    filter: drop-shadow(0 0 5px rgba(0, 0, 0, 0.8));

    &:before {
      content: " ";
      background: url("../assets/shroud.png") center -10px no-repeat;
      background-size: auto 110%;
      position: absolute;
      margin-left: -50%;
      width: 100%;
      height: 100%;
      left: 50%;
      top: -30%;
      opacity: 0;
      transform: perspective(400px) scale(1.5);
      transform-origin: top center;
      transition: all 200ms;
      pointer-events: none;
    }

    #townsquare:not(.spectator) &:hover:before {
      opacity: 0.5;
      top: -10px;
      transform: scale(1);
    }
  }

  &.dead .shroud:before {
    opacity: 1;
    top: 0;
    transform: perspective(400px) scale(1);
  }

  #townsquare:not(.spectator) &.dead .shroud:hover:before {
    opacity: 1;
  }
}

/****** Life token *******/
.player {
  z-index: 1;

  .life {
    border-radius: 50%;
    width: 100%;
    background: url("../assets/life.png") center center;
    background-size: 100%;
    border: 3px solid black;
    box-shadow: 0 0 10px rgba(0, 0, 0, 0.5);
    pointer-events: none;
    transition: transform 200ms ease-in-out;
    transform: perspective(400px) rotateY(180deg);
    backface-visibility: hidden;
    position: absolute;
    left: 0;
    top: 0;

    &:before {
      content: " ";
      display: block;
      padding-top: 100%;
    }
  }

  &.dead {
    &.no-vote .life:after {
      display: none;
    }

    .life {
      background-image: url("../assets/death.png");

      &:after {
        content: " ";
        position: absolute;
        left: 0;
        top: 0;
        width: 100%;
        background: url("../assets/vote.png") center center no-repeat;
        background-size: 50%;
        height: 100%;
        pointer-events: none;
      }
    }
  }

  &.traveler .life {
    filter: grayscale(100%);
  }
}

#townsquare.public .player {
  .shroud {
    transform: perspective(400px) rotateX(90deg);
    pointer-events: none;
  }

  .life {
    transform: perspective(400px) rotateY(0deg);
  }

  &.traveler:not(.dead) .token {
    transform: perspective(400px) scale(0.8);
    pointer-events: none;
    transition-delay: 0s;
  }

  &.traveler.dead .token {
    transition-delay: 0s;
  }
}

/***** Role token ******/
.player .token {
  // z-index: 4;
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  transition: transform 200ms ease-in-out;
  transform: perspective(400px) rotateY(0deg);
  backface-visibility: hidden;
}
.player .avatar,
.player .token {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
}

.player .avatar {
  border-radius: 50%;
  padding: 6%;
  cursor: pointer;
}

.player .avatar img {
  border-radius: 50%;
  pointer-events: none;
  width: 100%;
  height: 100%;
}

.player .avatar img.on {
  filter: blur(3px);
}

.player .vote-token-hitbox {
  position: absolute;
  inset: 0;
  z-index: 5;
  width: 100%;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  cursor: pointer;
}

.player .vote-ready-status {
  position: absolute;
  left: 50%;
  top: -11%;
  z-index: 6;
  transform: translateX(-50%);
  min-width: 58%;
  padding: 2px 7px;
  border: 2px solid #000;
  border-radius: 999px;
  background: rgba(130, 27, 27, 0.92);
  color: #fff;
  font-size: 12px;
  font-weight: bold;
  line-height: 1.2;
  text-align: center;
  white-space: nowrap;
  pointer-events: none;
  text-shadow: 0 1px 2px #000;
  box-shadow: 0 0 6px rgba(0, 0, 0, 0.6);

  &.ready {
    background: rgba(31, 102, 61, 0.92);
  }
}

#townsquare.public .circle .token {
  transform: perspective(400px) rotateY(-180deg);
}

/****** Player choice icons *******/
.player .overlay {
  width: 100%;
  position: absolute;
  pointer-events: none;
  top: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  &:after {
    content: " ";
    display: block;
    padding-top: 100%;
  }
}
.player .overlay .sit-prompt {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  padding: 6px 10px;
  border-radius: 999px;
  background: rgba(12, 24, 38, 0.72);
  border: 1px solid rgba(110, 193, 255, 0.65);
  color: #e8f5ff;
  font-size: 72%;
  font-weight: bold;
  line-height: 1.15;
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.9);
  box-shadow: 0 0 10px rgba(45, 140, 240, 0.35);
  z-index: 3;

  svg {
    position: static;
    width: 1.15em;
    height: 1.15em;
    color: #7cc8ff;
    pointer-events: none;
  }
}

.player.vacant-seat-cta {
  .token.seat-token {
    box-shadow:
      0 0 0 2px rgba(110, 193, 255, 0.65),
      0 0 14px rgba(45, 140, 240, 0.4);
  }

  > .name {
    border-color: rgba(110, 193, 255, 0.8);
    color: #e8f5ff;
  }
}

.player .overlay .sitDown {
  position: relative;
  text-align: left;
  white-space: nowrap;
  background: rgba(0, 0, 0, 0.5);
  padding: 2px 5px;
  border-radius: 10px;
  border: 2px solid #000;
  // margin-left: 15px;
  cursor: pointer;
  box-shadow: 0 0 5px rgba(0, 0, 0, 0.5);
  width: 60%;
  height: 60%;
  transform: scale(1.3);
  font-size: 90%;
}
.player .overlay svg {
  position: absolute;
  filter: drop-shadow(0 0 3px black);
  z-index: 2;
  cursor: pointer;
  &.swap,
  &.swap-role,
  &.move,
  &.nominate,
  &.vote,
  &.cancel {
    width: 50%;
    height: 60%;
    opacity: 0;
    pointer-events: none;
    transition: all 250ms;
    transform: scale(0.2);
    * {
      stroke-width: 10px;
      stroke: white;
      fill: url(#default);
    }
    &:hover *,
    &.fa-hand-paper * {
      fill: url(#demon);
    }
    &.fa-times * {
      fill: url(#townsfolk);
    }
    &.vote-question * {
      fill: #ffd84a;
    }
    &.warning * {
      fill: url(#demon);
    }
  }
}

// other player voted yes, but is not locked yet
#townsquare.vote .player.vote-yes .overlay svg.vote.fa-hand-paper {
  opacity: 0.5;
  transform: scale(1);
}

// a locked vote yes | a locked vote no
#townsquare.vote .player.vote-lock.vote-yes .overlay svg.vote.fa-hand-paper,
#townsquare.vote .player.vote-lock:not(.vote-yes) .overlay svg.vote.fa-times {
  opacity: 1;
  transform: scale(1);
}

// a locked vote can be clicked on by the ST
#townsquare.vote:not(.spectator) .player.vote-lock .overlay svg.vote {
  pointer-events: all;
}

// the seated player can see their own cast vote during secret voting
#townsquare.vote.spectator
  .player.vote-own:not(.vote-yes)
  .overlay
  svg.vote.fa-times,
#townsquare.vote.spectator
  .player.vote-own.vote-yes
  .overlay
  svg.vote.fa-hand-paper {
  opacity: 1;
  transform: scale(1);
}

#townsquare.vote .player.voting-turn .token {
  box-shadow:
    0 0 0 3px rgba(255, 214, 102, 0.95),
    0 0 18px rgba(255, 214, 102, 0.78);
}

#townsquare.vote.spectator .player.vote-unknown .overlay svg.vote,
#townsquare.vote.spectator
  .player.vote-unknown.vote-lock.vote-yes
  .overlay
  svg.vote.fa-hand-paper,
#townsquare.vote.spectator
  .player.vote-unknown.vote-lock:not(.vote-yes)
  .overlay
  svg.vote.fa-times {
  opacity: 0;
  transform: scale(0.2);
  pointer-events: none;
}

#townsquare.vote.spectator .player.vote-unknown .overlay svg.vote.vote-question,
#townsquare.vote.spectator
  .player.vote-unknown.vote-lock
  .overlay
  svg.vote.vote-question {
  opacity: 1;
  transform: scale(1);
}

.vote-enter-active,
.vote-leave-active,
.vote-appear-active,
.vote-move {
  transition: all 250ms ease-in-out;
}

/* Defines the initial state for entering and appearing elements. */
.vote-enter,
.vote-appear {
  opacity: 0;
  transform: scale(0.2);
}

/* Defines the final state for entering and appearing elements. */
.vote-enter-to,
.vote-appear-to {
  opacity: 1;
  transform: scale(1);
}

/* Defines the final state for leaving elements. */
.vote-leave-to {
  opacity: 0;
  transform: scale(0.2);
}

li.from:not(.nominate) .player .overlay svg.cancel {
  opacity: 1;
  transform: scale(1);
  pointer-events: all;
}

li.swap:not(.from) .player .overlay svg.swap,
li.swap-role:not(.from) .player .overlay svg.swap-role,
li.nominate .player .overlay svg.nominate,
li.move:not(.from) .player .overlay svg.move {
  opacity: 1;
  transform: scale(1);
  pointer-events: all;
}

/****** Vote icon ********/
.player .has-vote {
  color: #fff;
  filter: drop-shadow(0 0 3px black);
  transition: opacity 250ms;
  z-index: 2;

  #townsquare.public & {
    opacity: 0;
    pointer-events: none;
  }
}

.has-vote {
  position: absolute;
  margin-top: -15%;
  right: 2px;
}

.player .secret-no-vote {
  color: red;
  filter: drop-shadow(0 0 3px black);
  transition: opacity 250ms;
  z-index: 2;

  #townsquare.public & {
    opacity: 0;
    pointer-events: none;
  }
}

.secret-no-vote {
  position: absolute;
  margin-top: -15%;
  right: 2px;
}

.player .multiple-votes {
  color: #fff;
  cursor: default;
  filter: drop-shadow(0 0 3px black);
  transition: opacity 250ms;
  z-index: 2;

  #townsquare.public & {
    opacity: 0;
    pointer-events: none;
  }
}

.multiple-votes {
  position: absolute;
  margin-top: -17%;
  right: -0.6vw;
}

.multiple-votes span {
  font-size: 80%;
}

/****** Role specific icon ********/
.player .designated-role {
  color: #fff;
  filter: drop-shadow(0 0 3px black);
  transition: opacity 250ms;
  z-index: 2;

  &.is-using-wraith {
    color: red;
  }

  #townsquare.public & {
    opacity: 0;
    pointer-events: none;
  }
}

.designated-role {
  position: absolute;
  top: 0px;
  right: 2px;
}

#slash {
  z-index: 3;
  pointer-events: none;
}

/****** Marked icon ******/
.player .marked {
  position: absolute;
  width: 100%;
  top: 0;
  filter: drop-shadow(0px 0px 6px black);
  pointer-events: none;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: opacity 250ms;
  opacity: 0;
  &:before {
    content: " ";
    padding-top: 100%;
    display: block;
  }
  svg {
    height: 60%;
    width: 60%;
    position: absolute;
    stroke: white;
    stroke-width: 15px;
    path {
      fill: white;
    }
  }
}
.player.marked .marked {
  opacity: 0.5;
}

/****** Seat icon ********/
.player .seat {
  position: absolute;
  left: 2px;
  margin-top: -15%;
  color: #fff;
  filter: drop-shadow(0 0 3px black);
  cursor: default;
  z-index: 2;
  &.highlight {
    animation-iteration-count: 1;
    animation: redToWhite 1s normal forwards;
  }
}

// highlight animation
@keyframes redToWhite {
  from {
    color: $demon;
  }
  to {
    color: white;
  }
}

/***** Player name *****/
.player > .name {
  right: 10%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 80%;
  line-height: 170%;
  cursor: pointer;
  white-space: nowrap;
  width: 120%;
  background: rgba(0, 0, 0, 0.5);
  border: 3px solid black;
  border-radius: 10px;
  top: 5px;
  box-shadow: 0 0 5px black;
  padding: 0 4px;

  .online-dot {
    flex: 0 0 7px;
    width: 7px;
    height: 7px;
    margin-left: 2px;
    margin-right: 4px;
    border-radius: 50%;
    background: #8c959f;
    box-shadow: 0 0 3px rgba(0, 0, 0, 0.9);

    &.online {
      background: #2ecc71;
      box-shadow: 0 0 5px rgba(46, 204, 113, 0.85);
    }
  }

  svg {
    top: 3px;
    margin-right: 2px;
  }

  span:not(.online-dot) {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: center;
    flex-grow: 1;
  }

  #townsquare:not(.spectator) &:hover,
  &.active {
    color: red;
  }
}

.player.dead > .name {
  opacity: 0.5;
}

/***** Player menu *****/
.player > .menu {
  position: absolute;
  left: 110%;
  bottom: -5px;
  text-align: left;
  white-space: nowrap;
  background: rgba(0, 0, 0, 0.5);
  padding: 2px 5px;
  border-radius: 10px;
  border: 3px solid #000;
  margin-left: 15px;
  cursor: pointer;
  box-shadow: 0 0 5px rgba(0, 0, 0, 0.5);

  &:before {
    content: " ";
    width: 0;
    height: 0;
    position: absolute;
    border: 10px solid transparent;
    border-right-color: black;
    right: 100%;
    bottom: var(--before);
    margin-right: 2px;
  }

  li:hover {
    color: red;
  }

  li.warning {
    color: red;
  }

  li.disabled {
    cursor: not-allowed;
    opacity: 0.5;
    &:hover {
      color: white;
    }
  }

  svg {
    margin-right: 2px;
  }
}

/***** Ability text *****/
#townsquare.public .circle .ability {
  display: none;
}
.circle .player .shroud:hover ~ .token .ability,
.circle .player .token:hover .ability {
  opacity: 1;
}

.circle .player .shroud:hover ~ .token.seat-token .ability,
.circle .player .token.seat-token:hover .ability,
.circle .player .token.seat-token .ability {
  display: none !important;
  opacity: 0 !important;
}

/**** Night reminders ****/
.player .night-order {
  z-index: 3;
}

.player .night-order.current em {
  right: -14%;
  width: 28px;
  height: 28px;
  font-size: 70%;
  border-width: 2px;
  color: #fff;
  background: linear-gradient(180deg, rgba(0, 0, 0, 1) 0%, #6f6a5d 100%);
}

.player.dead .night-order em {
  color: #ddd;
  background: linear-gradient(180deg, rgba(0, 0, 0, 1) 0%, gray 100%);
}

@media (hover: none), (pointer: coarse) {
  .player .night-order.current em {
    right: -10%;
    width: 18px;
    height: 18px;
    border-width: 1px;
    font-size: 52%;
  }
}

/***** Reminder token *****/
.circle .reminder {
  background: url("../assets/reminder.png") center center;
  background-size: 100%;
  width: 50%;
  height: 0;
  padding-bottom: 50%;
  box-sizing: content-box;
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 5px 0 0 -25%;
  border-radius: 50%;
  border: 3px solid black;
  box-shadow: 0 0 10px rgba(0, 0, 0, 0.5);
  transition: all 200ms;
  cursor: pointer;

  .text {
    line-height: 90%;
    color: black;
    font-size: 50%;
    font-weight: bold;
    text-align: center;
    margin-top: 50%;
    height: 100%;
    width: 100%;
    position: absolute;
    top: 15%;
    text-shadow:
      0 1px 1px #f6dfbd,
      0 -1px 1px #f6dfbd,
      1px 0 1px #f6dfbd,
      -1px 0 1px #f6dfbd;
  }

  .icon,
  &:after {
    content: " ";
    position: absolute;
    top: 0;
    width: 90%;
    height: 90%;
    background-size: 100%;
    background-position: center 0;
    background-repeat: no-repeat;
    background-image: url("../assets/icons/plus.png");
    transition: opacity 200ms;
  }

  &:after {
    background-image: url("../assets/icons/x.png");
    opacity: 0;
    top: 5%;
  }

  &.storytellerMessage {
    box-shadow:
      0 0 0 2px rgba(90, 165, 255, 0.85),
      0 0 10px rgba(0, 0, 0, 0.75);

    &:hover:after {
      opacity: 0;
    }

    &.message-unread {
      box-shadow:
        0 0 0 2px rgba(255, 214, 102, 0.95),
        0 0 14px rgba(255, 196, 0, 0.8);
      animation: messagePulse 1.6s ease-in-out infinite;
    }

    .reminder-unread-badge {
      position: absolute;
      top: -4px;
      right: -4px;
      min-width: 16px;
      height: 16px;
      padding: 0 4px;
      box-sizing: border-box;
      border-radius: 999px;
      background: #e52424;
      border: 1.5px solid #fff;
      color: #fff;
      font-size: 10px;
      font-weight: bold;
      line-height: 13px;
      text-align: center;
      pointer-events: none;
    }
  }

  &.add {
    opacity: 0;
    top: 30px;
    &:after {
      display: none;
    }
    .icon {
      top: 5%;
    }
  }

  &.custom {
    .icon {
      display: none;
    }
    .text {
      font-size: 70%;
      word-break: break-word;
      margin-top: 0;
      display: flex;
      align-items: center;
      align-content: center;
      justify-content: center;
      border-radius: 50%;
      top: 0;
    }
  }

  &:hover:before {
    opacity: 0;
  }
  &:hover:after {
    opacity: 1;
  }

  &.armed-delete:before {
    opacity: 0;
  }
  &.armed-delete:after {
    opacity: 1;
  }
}

@media (hover: none), (pointer: coarse) {
  .circle li .reminder:hover:after {
    opacity: 0;
  }
  .circle li .reminder.armed-delete:after {
    opacity: 1;
  }
}

.circle .reminderHoverTarget {
  opacity: 0;
  width: calc(50% + 8px);
  padding-top: calc(50% + 38px);
  margin-top: calc(-25% - 33px);
  margin-left: calc(-25% - 1px);
  border-radius: 0 0 999px 999px;
  pointer-events: auto;
  transform: none !important;
  z-index: -1;
}

.circle li:hover .reminder.add {
  opacity: 1;
  top: 0;
}
.circle li:hover .reminder.add:before {
  opacity: 1;
}

#townsquare.public .reminder {
  opacity: 0;
  pointer-events: none;
}
@keyframes messagePulse {
  0%,
  100% {
    box-shadow:
      0 0 0 2px rgba(255, 214, 102, 0.95),
      0 0 10px rgba(255, 196, 0, 0.65);
  }
  50% {
    box-shadow:
      0 0 0 3px rgba(255, 232, 140, 1),
      0 0 18px rgba(255, 196, 0, 0.95);
  }
}
</style>
