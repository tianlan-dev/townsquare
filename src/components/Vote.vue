<template>
  <div id="vote">
    <div class="arrows">
      <span class="nominee" :style="nomineeStyle"></span>
      <span class="nominator" :style="nominatorStyle"></span>
    </div>
    <div class="overlay">
      <em class="blue">{{
        session.nomination[0] + 1 + ". " + nominator.name
      }}</em>
      提名了 <em>{{ session.nomination[1] + 1 + ". " + nominee.name }}</em
      >！
      <br />
      <template v-if="isSecretVoteHiddenForSpectator">
        <em class="blue">闭眼投票进行中</em>
      </template>
      <template v-else>
        <em class="blue">
          {{ voteTotal }}
          票
        </em>
      </template>

      <em v-if="!isExileNomination">
        （满{{ Math.ceil(alive / 2) }}票通过）
      </em>
      <em v-else>（满{{ Math.ceil(players.length / 2) }}票通过）</em>

      <div v-if="!isDayPhase">只有白天阶段才能进行提名和投票操作。</div>
      <template v-else-if="!session.isSpectator">
        <div class="current-voter-panel" v-if="session.isVoteInProgress && currentVoter">
          <div class="current-voter-title">
            当前投票：<em>{{ currentVoterLabel }}</em>
          </div>
          <div class="button-group">
            <div class="button demon" @click="forceCurrentVote(true)">
              帮 TA 投票
            </div>
            <div class="button townsfolk" @click="forceCurrentVote(false)">
              帮 TA 不投
            </div>
          </div>
        </div>
        <div class="vote-finished-hint" v-else-if="isVoteFinished">
          投票已结束，可核对票数后点击「记录」
        </div>
        <div class="button-group">
          <div
            class="button townsfolk"
            v-if="!session.isVoteInProgress && !isVoteFinished"
            :class="{ disabled: isVoteReadyWaiting }"
            @click="startVoteReady"
          >
            {{ isVoteReadyWaiting ? "等待准备" : "开始" }}
          </div>
          <div
            class="button"
            v-if="session.isVoteInProgress || isVoteFinished"
            @click="stop"
          >
            重置
          </div>
          <div class="button townsfolk" v-if="canRecordVote" @click="record">
            记录
          </div>
          <div class="button demon" @click="finish">关闭</div>
        </div>
        <div class="mark-section" v-if="!isExileNomination">
          <div class="mark-hint">
            处决标记会在「记录」后自动计算（仅特殊情况需手动调整）
          </div>
          <div class="button-group mark">
            <div
              class="button"
              :class="{
                disabled: session.nomination[1] === session.markedPlayer,
              }"
              @click="setMarked"
            >
              手动标记处决
            </div>
            <div class="button" @click="removeMarked">手动清除标记</div>
          </div>
        </div>

        <div
          class="secretVote"
          v-if="!session.isVoteInProgress && !isVoteFinished"
          @click="setSecretVote()"
        >
          <span
            >闭眼投票
            <em
              ><font-awesome-icon
                :icon="[
                  'fas',
                  session.isSecretVote ? 'check-square' : 'square',
                ]"
            /></em>
          </span>
        </div>
        <div class="vote-ready-panel" v-if="isVoteReadyWaiting">
          <div>
            等待有票玩家准备：{{ voteReadyCount }}/{{ voteReadyEligibleCount }}
          </div>
          <div class="vote-ready-list" v-if="voteReadyWaitingNames.length">
            未准备：{{ voteReadyWaitingNames.join("、") }}
          </div>
          <div class="button demon" @click="forceStartVote">强制开始</div>
        </div>
      </template>
      <template v-else-if="showPlayerVoteReadyPrompt">
        <div class="vote-ready-panel player-ready">
          <div>投票即将开始</div>
          <div class="button-group">
            <div class="button townsfolk" @click="confirmVoteReady">已准备</div>
            <div class="button" @click="dismissVoteReady">关闭</div>
          </div>
        </div>
      </template>
      <template v-else-if="isMyTurnToVote">
        <div class="current-voter-panel player-turn">
          <div class="current-voter-title">轮到你投票了！请选择：</div>
          <div class="button-group">
            <div
              class="button demon"
              :class="{ disabled: isSubmittingCurrentVote }"
              @click="vote(true)"
            >
              投票
            </div>
            <div
              class="button townsfolk"
              :class="{ disabled: isSubmittingCurrentVote }"
              @click="vote(false)"
            >
              不投
            </div>
          </div>
        </div>
      </template>
      <div
        class="current-voter-hint"
        v-else-if="session.isVoteInProgress && currentVoter"
      >
        当前等待：{{ currentVoterLabel }} 决定…
      </div>
      <div class="vote-finished-hint" v-else-if="isVoteFinished">
        投票已结束
      </div>
      <div v-else-if="!player">请落座后投票！</div>
      <div
        v-if="session.isSpectator && !isSecretVoteHiddenForSpectator"
        v-show="session.isSecretVote"
      >
        闭眼投票
      </div>
    </div>
  </div>
</template>

<script>
import { mapGetters, mapState } from "vuex";

export default {
  computed: {
    ...mapState("players", ["players"]),
    ...mapState(["session", "grimoire"]),
    ...mapGetters({ alive: "players/alive", phaseInfo: "phaseInfo" }),
    nominator: function () {
      return this.players[this.session.nomination[0]];
    },
    nominatorStyle: function () {
      const players = this.players.length;
      const nomination = this.session.nomination[0];
      return {
        transform: `rotate(${Math.round((nomination / players) * 360)}deg)`,
        transitionDuration: "350ms",
      };
    },
    nominee: function () {
      return this.players[this.session.nomination[1]];
    },
    isExileNomination: function () {
      return !!(
        this.nominee &&
        this.nominee.role &&
        this.nominee.role.team === "traveler"
      );
    },
    nomineeStyle: function () {
      const players = this.players.length;
      const nomination = this.session.nomination[1];
      const lock = this.session.lockedVote;
      const rotation = (360 * (nomination + Math.min(lock, players))) / players;
      return {
        transform: `rotate(${Math.round(rotation)}deg)`,
        transitionDuration: "350ms",
      };
    },
    player: function () {
      return this.players.find((p) => p.id === this.session.playerId);
    },
    currentVoterSeat: function () {
      if (!this.session.nomination || !this.session.isVoteInProgress) return -1;
      const total = this.players.length;
      if (this.session.lockedVote < 1 || this.session.lockedVote > total) {
        return -1;
      }
      return (this.session.nomination[1] + this.session.lockedVote) % total;
    },
    currentVoter: function () {
      return this.currentVoterSeat >= 0
        ? this.players[this.currentVoterSeat]
        : null;
    },
    currentVoterLabel: function () {
      if (this.currentVoterSeat < 0) return "";
      const name = this.currentVoter
        ? this.currentVoter.name || "空座位"
        : "空座位";
      return `${this.currentVoterSeat + 1}. ${name}`;
    },
    isVoteFinished: function () {
      return (
        !this.session.isVoteInProgress &&
        this.session.lockedVote > this.players.length
      );
    },
    isSecretVoteHiddenForSpectator: function () {
      return (
        this.session.isSpectator &&
        this.session.isSecretVote &&
        this.session.isVoteInProgress &&
        !this.isExileNomination
      );
    },
    isMyTurnToVote: function () {
      if (!this.session.isSpectator) return false;
      if (!this.isDayPhase) return false;
      if (!this.session.isStorytellerOnline) return false;
      if (!this.session.isVoteInProgress) return false;
      if (!this.player || !this.playerCanVote(this.player)) return false;
      return (
        this.currentVoterSeat >= 0 &&
        this.currentVoterSeat === this.currentPlayerSeat
      );
    },
    isSubmittingCurrentVote: function () {
      return (
        this.submittingLockStep > 0 &&
        this.submittingLockStep === this.session.lockedVote
      );
    },
    canRecordVote: function () {
      return this.isDayPhase && this.isVoteFinished;
    },
    isDayPhase: function () {
      return this.phaseInfo.isDay;
    },
    voteTotal: function () {
      return this.session.votes.reduce(
        (total, vote) =>
          total + (typeof vote === "number" ? vote : vote ? 1 : 0),
        0,
      );
    },
    voteWeight: function () {
      if (this.isExileNomination) return 1;
      return this.player ? Math.max(1, Number(this.player.votes) || 1) : 1;
    },
    currentPlayerSeat: function () {
      return this.players.findIndex((p) => p.id === this.session.playerId);
    },
    isVoteReadyWaiting: function () {
      return this.session.voteReadyStatus === "waiting";
    },
    voteReadyEligibleCount: function () {
      return this.session.voteReadyEligibleSeats.length;
    },
    voteReadyCount: function () {
      return this.session.voteReadySeats.length;
    },
    voteReadyWaitingSeats: function () {
      return this.session.voteReadyEligibleSeats.filter(
        (seat) => !this.session.voteReadySeats.includes(seat),
      );
    },
    voteReadyWaitingNames: function () {
      return this.voteReadyWaitingSeats.map((seat) => {
        const player = this.players[seat];
        return `${seat + 1}.${player ? player.name || "空座位" : "空座位"}`;
      });
    },
    isVoteReadyComplete: function () {
      return (
        this.isVoteReadyWaiting &&
        this.voteReadyEligibleCount > 0 &&
        this.voteReadyCount >= this.voteReadyEligibleCount
      );
    },
    showPlayerVoteReadyPrompt: function () {
      if (!this.session.isSpectator) return false;
      if (!this.isVoteReadyWaiting) return false;
      if (this.currentPlayerSeat < 0) return false;
      if (!this.session.voteReadyEligibleSeats.includes(this.currentPlayerSeat))
        return false;
      if (this.session.voteReadySeats.includes(this.currentPlayerSeat))
        return false;
      return !this.session.voteReadyDismissedSeats.includes(
        this.currentPlayerSeat,
      );
    },
    voters: function () {
      const nomination = this.session.nomination[1];
      const voters = Array(this.players.length)
        .fill("")
        .map((x, index) =>
          this.session.votes[index] ? this.players[index].name : "",
        );
      const reorder = [
        ...voters.slice(nomination + 1),
        ...voters.slice(0, nomination + 1),
      ];
      return (
        this.session.lockedVote
          ? reorder.slice(0, this.session.lockedVote - 1)
          : reorder
      ).filter((n) => !!n);
    },
  },
  data() {
    return {
      submittingLockStep: 0,
    };
  },
  watch: {
    isVoteReadyComplete(val) {
      if (val) this.forceStartVote();
    },
    "session.lockedVote"() {
      this.submittingLockStep = 0;
    },
    "session.isVoteInProgress"(inProgress) {
      if (!inProgress) this.submittingLockStep = 0;
    },
  },
  methods: {
    playerCanVote(player) {
      if (!player) return false;
      if (this.isExileNomination) return true;
      return !player.isDead || (!player.isVoteless && !player.isSecretVoteless);
    },
    nextEligibleLockStep(fromStep) {
      const total = this.players.length;
      if (!this.session.nomination || !total) return total + 1;
      const nomineeIndex = this.session.nomination[1];
      for (let step = Math.max(1, fromStep); step <= total; step++) {
        const seatIndex = (nomineeIndex + step) % total;
        if (this.playerCanVote(this.players[seatIndex])) {
          return step;
        }
      }
      return total + 1;
    },
    eligibleVoteReadySeats() {
      return this.players
        .map((player, seat) => ({ player, seat }))
        .filter(
          ({ player }) =>
            player &&
            player.id &&
            player.id !== "host" &&
            this.playerCanVote(player),
        )
        .map(({ seat }) => seat);
    },
    startVoteReady() {
      if (!this.isDayPhase) return;
      if (this.session.isSpectator) return;
      if (this.session.isVoteInProgress || this.isVoteFinished) return;
      if (this.isVoteReadyWaiting) return;
      const eligibleSeats = this.eligibleVoteReadySeats();
      if (!eligibleSeats.length) {
        this.forceStartVote();
        return;
      }
      this.$store.commit("session/startVoteReady", eligibleSeats);
    },
    confirmVoteReady() {
      if (this.currentPlayerSeat < 0) return;
      this.$store.commit("session/voteReady", this.currentPlayerSeat);
    },
    dismissVoteReady() {
      if (this.currentPlayerSeat < 0) return;
      this.$store.commit("session/voteReadyDismissed", this.currentPlayerSeat);
    },
    forceStartVote() {
      if (this.session.isSpectator) return;
      if (!this.isDayPhase) return;
      if (this.session.isVoteInProgress) return;
      this.$store.commit("session/clearVoteReady");
      this.$store.commit("session/clearVotes");
      const firstStep = this.nextEligibleLockStep(1);
      this.$store.commit("session/lockVote", firstStep);
      this.$store.commit(
        "session/setVoteInProgress",
        firstStep <= this.players.length,
      );
    },
    forceCurrentVote(voteBool) {
      if (this.session.isSpectator) return;
      if (!this.isDayPhase) return;
      if (!this.session.isVoteInProgress) return;
      if (this.currentVoterSeat < 0 || !this.currentVoter) return;
      const voteWeight = this.isExileNomination
        ? 1
        : Math.max(1, Number(this.currentVoter.votes) || 1);
      const finalVote = voteBool ? voteWeight : 0;
      this.$store.commit("session/voteSync", [
        this.currentVoterSeat,
        finalVote,
      ]);
      const nextStep = this.nextEligibleLockStep(this.session.lockedVote + 1);
      this.$store.commit("session/lockVote", nextStep);
      if (nextStep > this.players.length) {
        this.$store.commit("session/setVoteInProgress", false);
      }
    },
    stop() {
      this.$store.commit("session/clearVoteReady");
      this.$store.commit("session/setVoteInProgress", false);
      this.$store.commit("session/lockVote", 0);
      this.$store.commit("session/clearVotes");
    },
    finish() {
      this.$store.commit("session/clearVoteReady");
      this.$store.commit("session/nomination");
    },
    record() {
      if (!this.isDayPhase) return;
      this.updateAutoMarkedPlayer();
      this.$store.commit("session/addHistory", this.players);
      this.$store.commit("session/addVoteSelected", {
        selected: false,
        players: this.players,
        save: true,
      });
      this.consumeRecordedGhostVotes();
      this.$store.commit("session/nomination", {
        nomination: false,
        recorded: true,
      });
    },
    updateAutoMarkedPlayer() {
      if (this.isExileNomination) return;
      if (!this.session.nomination) return;
      const nomineeIndex = this.session.nomination[1];
      const currentDay =
        this.session.nominationDay != null
          ? this.session.nominationDay
          : this.phaseInfo.day;
      const currentMajority = Math.ceil(this.alive / 2);
      const currentVotes = this.voteTotal;

      // 未达到处决门槛（当前存活人数的一半向上取整），保持原样
      if (currentVotes < currentMajority) return;

      // 统计当日此前已达处决门槛的所有处决投票最高票数
      const priorDayQualifiedMax = (this.session.voteHistory || []).reduce(
        (max, entry) => {
          if (!entry || entry.type !== "处决") return max;
          if (Number(entry.day) !== Number(currentDay)) return max;
          const entryVotes = Number(entry.votes) || 0;
          const entryMajority = Number(entry.majority) || 0;
          if (entryVotes < entryMajority) return max;
          return Math.max(max, entryVotes);
        },
        0,
      );

      if (currentVotes > priorDayQualifiedMax) {
        // 严格超过当日此前最高过线票，成为唯一最多 -> 自动标记处决
        this.$store.commit("session/setMarkedPlayer", {
          val: nomineeIndex,
          force: true,
        });
      } else if (currentVotes === priorDayQualifiedMax) {
        // 打平当日最高过线票，不再唯一最多 -> 自动清除骷髅头
        this.$store.commit("session/setMarkedPlayer", {
          val: -1,
          force: true,
        });
      }
      // 严格低于当日最高过线票 -> 保持原样不变
    },
    consumeRecordedGhostVotes() {
      if (this.isExileNomination) return;
      this.players.forEach((player, index) => {
        if (
          player &&
          player.isDead &&
          !player.isVoteless &&
          this.session.votes[index]
        ) {
          this.$store.commit("players/update", {
            player,
            property: "isVoteless",
            value: true,
          });
        }
      });
    },
    vote(voteBool) {
      if (!this.isMyTurnToVote || this.isSubmittingCurrentVote) return false;
      const index = this.currentPlayerSeat;
      if (index >= 0) {
        this.submittingLockStep = this.session.lockedVote;
        this.$store.commit("session/voteSync", [
          index,
          voteBool ? this.voteWeight : 0,
        ]);
      }
    },
    setMarked() {
      if (!this.isDayPhase) return;
      this.$store.commit("session/setMarkedPlayer", {
        val: this.session.nomination[1],
        force: true,
      });
    },
    removeMarked() {
      this.$store.commit("session/setMarkedPlayer", { val: -1, force: true });
    },
    setSecretVote() {
      if (this.session.isSpectator) return;
      if (!this.isDayPhase) return;
      if (this.session.isVoteInProgress) return;
      const isSecretVote = !this.session.isSecretVote;
      this.$store.commit("session/setSecretVote", isSecretVote);
    },
  },
};
</script>

<style lang="scss" scoped>
@import "../vars.scss";

#vote {
  position: absolute;
  width: 20%;
  z-index: 20;
  display: flex;
  align-items: center;
  align-content: center;
  justify-content: center;
  background: url("../assets/demon-head.png") center center no-repeat;
  background-size: auto 75%;
  text-align: center;
  text-shadow:
    0 1px 2px #000000,
    0 -1px 2px #000000,
    1px 0 2px #000000,
    -1px 0 2px #000000;

  .mark .button {
    font-size: 75%;
    margin: 0;
  }

  .mark-section {
    margin-top: 4px;
  }

  .mark-hint {
    font-size: 72%;
    line-height: 1.25;
    color: rgba(255, 255, 255, 0.78);
    margin-bottom: 3px;
  }

  &:after {
    content: " ";
    padding-bottom: 100%;
    display: block;
  }

  em {
    color: $demon;
    font-style: normal;
    font-weight: bold;
    &.blue {
      color: $townsfolk;
    }
  }

  svg {
    cursor: pointer;
    &:hover path {
      fill: url(#demon);
      stroke-width: 30px;
      stroke: white;
    }
  }
}

@keyframes arrow-cw {
  0% {
    opacity: 0;
    transform: rotate(-180deg);
  }
  100% {
    opacity: 1;
    transform: rotate(0deg);
  }
}

@keyframes arrow-ccw {
  0% {
    opacity: 0;
    transform: rotate(180deg);
  }
  100% {
    opacity: 1;
    transform: rotate(0deg);
  }
}

.arrows {
  position: absolute;
  display: flex;
  height: 150%;
  width: 25%;
  pointer-events: none;
  span {
    position: absolute;
    width: 100%;
    height: 100%;
    transition: transform 2.9s ease-in-out;
  }
  span:before {
    content: " ";
    width: 100%;
    height: 100%;
    display: block;
    background-size: auto 100%;
    background-repeat: no-repeat;
    background-position: center center;
    position: absolute;
    filter: drop-shadow(0px 0px 3px #000);
  }
  .nominator:before {
    background-image: url("../assets/clock-small.png");
    animation: arrow-ccw 1s ease-out;
  }
  .nominee:before {
    background-image: url("../assets/clock-big.png");
    animation: arrow-cw 1s ease-out;
  }
}

@keyframes countdown {
  0% {
    transform: scale(1.5);
    opacity: 0;
    filter: blur(20px);
  }
  10% {
    opacity: 1;
  }
  50% {
    transform: scale(1);
    filter: blur(0);
  }
  90% {
    color: $townsfolk;
    opacity: 1;
  }
  100% {
    opacity: 0;
  }
}

@keyframes countdown-go {
  0% {
    transform: scale(1.5);
    opacity: 0;
    filter: blur(20px);
  }
  10% {
    opacity: 1;
  }
  50% {
    transform: scale(1);
    filter: blur(0);
  }
  90% {
    color: $demon;
    opacity: 1;
  }
  100% {
    opacity: 0;
  }
}

.countdown {
  display: flex;
  position: absolute;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  audio {
    height: 0;
    width: 0;
    visibility: hidden;
  }
  span {
    position: absolute;
    font-size: 8em;
    font-weight: bold;
    opacity: 0;
  }
  span:nth-child(1) {
    animation: countdown 1100ms normal forwards;
  }
  span:nth-child(2) {
    animation: countdown 1100ms normal forwards 1000ms;
  }
  span:nth-child(3) {
    animation: countdown 1100ms normal forwards 2000ms;
  }
  span:nth-child(4) {
    animation: countdown-go 1100ms normal forwards 3000ms;
  }
}

.secretVote {
  cursor: pointer;
  color: white;
  &:hover {
    color: red;
  }
  em:not(#demon):not(.button) 
  // &.fa-check-square
  // &.fa-square
  {
    color: white !important;
    &:hover {
      color: inherit !important;
    }
  }
  svg {
    cursor: pointer !important;
    &:hover {
      fill: white !important;
    }
  }
}

.vote-ready-panel {
  margin: 6px auto 0;
  padding: 7px 9px;
  max-width: 95%;
  border: 2px solid rgba(255, 255, 255, 0.65);
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.72);
  color: #fff;
  font-size: 85%;
  line-height: 1.35;

  .button {
    margin-top: 5px;
  }
}

.vote-ready-list {
  margin-top: 4px;
  font-size: 90%;
  color: #f2d7d7;
}

.current-voter-panel {
  margin: 6px auto;
  padding: 7px 10px;
  max-width: 96%;
  border: 2px solid rgba(255, 214, 102, 0.75);
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.76);
  color: #fff;
  font-size: 88%;
  line-height: 1.35;

  &.player-turn {
    border-color: rgba(255, 214, 102, 0.95);
    box-shadow: 0 0 14px rgba(255, 214, 102, 0.45);
  }
}

.current-voter-title {
  margin-bottom: 5px;
  font-weight: bold;
}

.current-voter-hint,
.vote-finished-hint {
  margin: 6px auto;
  padding: 4px 8px;
  border-radius: 5px;
  background: rgba(0, 0, 0, 0.62);
  color: #f3e5ab;
  font-size: 85%;
}

img.icon {
  width: 20%;
  height: 100%;
  display: flex;
  flex-shrink: 0;
  flex-grow: 0;
  white-space: nowrap;
}
</style>
