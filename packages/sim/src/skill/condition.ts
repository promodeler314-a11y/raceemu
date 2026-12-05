import { bashinMeters, horseLane, styleValue, conditionValue } from '../data/constants.ts';
import { orderRateBoundaryOf, orderRateContinueOf } from '../data/orderRateResolve.ts';
import type { Corner, Straight } from '../data/track.ts';
import type { Rng, RngSet } from '../rng.ts';
import type { DerivedSetting, RandomPosition } from '../setting.ts';
import type { RaceState } from '../state.ts';
import { approximateTypeToState, ignoreConditions } from './approximate.ts';
import type { SkillCondition, SkillData } from './types.ts';

export interface RandomEntry {
  readonly start: number;
  readonly end: number;
}

/**
 * 1 つのスキルを組み立てるあいだだけ持ち回る場所。
 *
 * 同じスキルの発動条件どうしで共有するものを入れる。スキルをまたいでは
 * 共有しない（`calculator.ts` がスキルごとに作る）。
 */
export interface SkillScratch {
  /** ランダム発動区間。同じ区間を何度も計算し直さないために覚えておく。 */
  readonly areas: Map<string, RandomEntry[]>;
  /**
   * `random_lot_shared` の抽選結果（0 から 99）。まだ引いていなければ null。
   * 本家の `CalculatedConditions.sharedLot` にあたる。
   */
  sharedLot: number | null;
}

export function newSkillScratch(): SkillScratch {
  return { areas: new Map(), sharedLot: null };
}

function contains(entry: RandomEntry, position: number): boolean {
  return position >= entry.start && position <= entry.end;
}

export type Predicate = (state: RaceState) => boolean;

const ALWAYS: Predicate = () => true;

/**
 * 未対応の条件を記録する。実装漏れの発見に使う。
 *
 * ここに貯まるのは**走らせてみて初めて分かるもの**だけである。
 * スキルごとの分類（`classify.ts`）は条件式から決まるので、この集合には依らない。
 */
export const unsupportedConditions = new Set<string>();

/**
 * 継続判定を実装してある順位率の型。
 *
 * `compileCondition` と、走らせずに解く分類（`classify.ts`）が同じ表を見る。
 * ここに無い `order_rate_*_continue` は落ちる側（満たしている前提）になる。
 */
export const orderRateContinueTypes: ReadonlySet<string> = new Set([
  'order_rate_in20_continue',
  'order_rate_in40_continue',
  'order_rate_in50_continue',
  'order_rate_in80_continue',
  'order_rate_out20_continue',
  'order_rate_out40_continue',
  'order_rate_out50_continue',
  'order_rate_out70_continue',
]);

export function compileConditions(
  skill: SkillData,
  groups: readonly SkillCondition[][],
  setting: DerivedSetting,
  rng: RngSet,
  scratch: SkillScratch,
): Predicate {
  if (groups.length === 0) return ALWAYS;
  const compiled = groups.map((group) =>
    group
      .map((condition) => compileCondition(skill, condition, setting, rng, scratch))
      .filter((p): p is Predicate => p !== null),
  );
  return (state: RaceState) => compiled.some((group) => group.every((p) => p(state)));
}

function preChecked(condition: SkillCondition, target: number): Predicate {
  const result = condition.check(target);
  return () => result;
}

function checkInRace(condition: SkillCondition, target: (state: RaceState) => number): Predicate {
  return (state) => condition.check(target(state));
}

function checkInRaceBool(condition: SkillCondition, target: (state: RaceState) => boolean): Predicate {
  return (state) => condition.check(target(state) ? 1 : 0);
}

function checkSpecialState(condition: SkillCondition, adjust = 0): Predicate {
  const key = approximateTypeToState[condition.type]!;
  return (state) => condition.check((state.simulation.specialState[key] ?? 0) + adjust);
}

function withAssert(
  condition: SkillCondition,
  operator: string,
  value: number | null,
  build: () => Predicate,
): Predicate {
  if (condition.operator !== operator || (value !== null && condition.value !== value)) {
    unsupportedConditions.add(`${condition.type} ${condition.operator} ${condition.value}`);
    return ALWAYS;
  }
  return build();
}

function checkInRandom(
  calculated: Map<string, RandomEntry[]>,
  key: string,
  calcAreas: () => RandomEntry[],
): Predicate {
  let areas = calculated.get(key);
  if (areas === undefined) {
    areas = calcAreas();
    calculated.set(key, areas);
  }
  const fixed = areas;
  return (state) => fixed.some((area) => contains(area, state.simulation.position));
}

/**
 * レースが始まる前に値が決まる条件の、比較の相手。
 *
 * ここに載る型は、走らせなくても真偽が決まる。
 * 逆算や組み合わせ探索は、これを使って「このコースでは発動しようがない」
 * スキルを、1 レースも走らせずに候補から外す。
 * 判定の一致を保つため、compileCondition もこの表を通す。
 * 走ってみないと決まらない型には null を返す。
 */
export function staticConditionTarget(type: string, setting: DerivedSetting): number | null {
  const base = setting.base;
  const track = setting.trackDetail;
  switch (type) {
    case 'motivation':
      return conditionValue[base.uma.condition];
    case 'running_style':
      return styleValue[setting.basicRunningStyle];
    case 'rotation':
      return track.turn;
    case 'ground_type':
      return track.surface;
    case 'ground_condition':
      return base.track.condition;
    // 季節と天候と時刻は、指定があるときだけ判定する。
    // 省かれていれば null を返し、本家と同じく無視される側へ落ちる。
    case 'season':
      return base.track.season ?? null;
    case 'weather':
      return base.track.weather ?? null;
    case 'time':
      return base.track.time ?? null;
    case 'distance_type':
      return track.distanceType;
    case 'track_id':
      return track.raceTrackId;
    case 'is_dirtgrade':
      return track.isDirtGrade ? 1 : 0;
    case 'is_basis_distance':
      return track.isBasisDistance;
    case 'is_abroad':
      return base.track.location >= 10200 ? 1 : 0;
    case 'base_speed':
      return base.uma.speed;
    case 'base_stamina':
      return base.uma.stamina;
    case 'base_power':
      return base.uma.power;
    case 'base_guts':
      return base.uma.guts;
    case 'base_wiz':
      return base.uma.wisdom;
    case 'course_distance':
      return setting.courseLength;
    // 人気（popularity）はここに載せない。出走前に値は決まるが、「All-in!!」が
    // 人気条件を無視させるとレース中に満たす側へ倒れる（compileCondition の注記）。
    // ここに載せると、走らせずに候補を落とす判定が、人気を無視されて発動するものまで落とす。
    // 人気で落とす判定は static-screen.ts が、無視されうるかを見てから行う。
    case 'corner_count':
      return track.corners.length;
    case 'is_tight_track':
      return track.tightTrack;
    default:
      return null;
  }
}

function compileCondition(
  skill: SkillData,
  condition: SkillCondition,
  setting: DerivedSetting,
  rng: RngSet,
  scratch: SkillScratch,
): Predicate | null {
  const base = setting.base;
  const track = setting.trackDetail;
  const areaRng = rng.stream('randomArea', skill.id);

  const staticTarget = staticConditionTarget(condition.type, setting);
  if (staticTarget !== null) return preChecked(condition, staticTarget);

  // 順位率を一定のあいだ保ち続ける条件。
  // switch の case に並べずに表で引くのは、実装してある型の一覧を
  // 分類（classify.ts）と 1 か所で共有するためである。
  // 表に無い型（order_rate_in30_continue など）は default に落ち、
  // 従来どおり満たしている前提になる。
  if (orderRateContinueTypes.has(condition.type)) {
    const type = condition.type;
    if (orderRateContinueOf(type, base.track.gateCount) === undefined) {
      // 9 頭と 12 頭で注記の表に無い帯か、1〜18 の整数でない頭数。従来どおり満たしている前提にする。
      // 9 頭と 12 頭以外の 2〜18 頭は式で延ばした境界で判定する（docs/order-condition.md 2.2 節）。
      unsupportedConditions.add(`${type} (${base.track.gateCount}頭)`);
      return () => true;
    }
    // 状態はフレームごとに calculator が落としていく。1 なら一度も外れていない。
    return (s) => (s.simulation.specialState[type] ?? 1) > 0;
  }

  switch (condition.type) {
    case 'hp_per':
      return checkInRace(condition, (s) => Math.trunc((s.simulation.sp / s.setting.spMax) * 100));
    case 'activate_count_heal':
      return checkInRace(condition, (s) => s.simulation.healTriggerCount);
    case 'activate_count_all':
      return checkInRace(condition, (s) => s.simulation.skillTriggerCount.total);
    case 'activate_count_start':
      return checkInRace(condition, (s) => s.simulation.skillTriggerCount.inPhase[0]!);
    case 'activate_count_later_half':
      return checkInRace(condition, (s) => s.simulation.skillTriggerCount.inLaterHalf);
    case 'activate_count_middle':
      return checkInRace(condition, (s) => s.simulation.skillTriggerCount.inPhase[1]!);
    case 'activate_count_end_after':
      return checkInRace(condition, (s) => s.simulation.skillTriggerCount.inAfterPhase2);
    case 'accumulatetime':
      return checkInRace(condition, (s) => Math.trunc(s.simulation.currentTime));
    case 'straight_front_type':
      return checkInRace(condition, (s) => getStraightFrontType(s));
    case 'is_goodstart':
      return checkInRace(condition, (s) => (s.simulation.startDelay <= 0.05 ? 1 : 0));
    case 'is_badstart':
      return checkInRace(condition, (s) => (s.simulation.startDelay >= 0.08 ? 1 : 0));
    case 'temptation_count':
      return checkInRace(condition, (s) => (s.simulation.hasTemptation ? 1 : 0));
    case 'remain_distance':
      return checkInRace(condition, (s) => Math.trunc(setting.courseLength - s.simulation.startPosition));

    /**
     * 人気。値は出走前に決まるが、`simulation.ignorePopularity` が立っていれば常に満たす。
     *
     * 旗は出走前に `applyPassive`（calculator.ts）が、人気条件を無視させる効果
     * （「All-in!!」）を持つ枠の条件を見て立てる。組み立ての時点ではまだ決まって
     * いないので、レース中の判定にしてある（本家 SkillChecker.kt の 2026-09-28 の変更）。
     * 人気が合っていれば旗を見るまでもないので、そのときは常に真を返す。
     */
    case 'popularity': {
      if (condition.check(base.uma.popularity)) return ALWAYS;
      return (s) => s.simulation.ignorePopularity;
    }

    /**
     * 所持している継承スキルの数（「連綿」）。
     *
     * 本家と同じく、持っているスキルのうち rarity 'inherit'（固有の継承版）だけを数える。
     * 継承進化（rarity 'special'）と、継承で足した白は数えない。
     *
     * 出走前に値が決まるが、`staticConditionTarget` には載せない。あちらは候補を 1 つずつ
     * 足して見る判定にも使われ、組み合わせで継承スキルが増えると答えが変わるためである。
     */
    case 'succession_skill_count':
      return preChecked(condition, base.skills.filter((s) => s.rarity === 'inherit').length);

    case 'distance_rate_after_random':
      return withAssert(condition, '==', null, () =>
        checkInRandom(scratch.areas, condition.type + condition.value, () =>
          chooseRandom(setting, areaRng, setting.courseLength * condition.value * 0.01, setting.courseLength),
        ),
      );
    case 'corner_random':
      return withAssert(condition, '==', null, () =>
        checkInRandom(scratch.areas, condition.type + condition.value, () =>
          initCornerRandom(setting, areaRng, condition.value),
        ),
      );
    case 'all_corner_random':
      return withAssert(condition, '==', 1, () =>
        checkInRandom(scratch.areas, condition.type, () => initAllCornerRandom(setting, areaRng)),
      );
    case 'slope':
      return checkInRace(condition, (s) => s.getSlopeInt());
    case 'up_slope_random':
      return withAssert(condition, '==', 1, () =>
        checkInRandom(scratch.areas, condition.type, () => initSlopeRandom(setting, areaRng, true)),
      );
    case 'up_slope_random_later_half':
      return withAssert(condition, '==', 1, () =>
        checkInRandom(scratch.areas, condition.type, () =>
          initSlopeRandomLaterHalf(setting, areaRng, true),
        ),
      );
    case 'down_slope_random':
      return withAssert(condition, '==', 1, () =>
        checkInRandom(scratch.areas, condition.type, () => initSlopeRandom(setting, areaRng, false)),
      );
    case 'down_slope_random_later_half':
      return withAssert(condition, '==', 1, () =>
        checkInRandom(scratch.areas, condition.type, () =>
          initSlopeRandomLaterHalf(setting, areaRng, false),
        ),
      );

    case 'distance_rate':
      return checkInRace(condition, (s) =>
        Math.trunc((s.simulation.position * 100.0) / setting.courseLength),
      );

    case 'phase_random':
      return checkInRandom(scratch.areas, condition.type + condition.value, () =>
        initPhaseRandom(setting, areaRng, condition.value, 0.0, 1.0),
      );
    case 'phase_firsthalf':
      return checkInRace(condition, (s) => {
        // **助走の途中は、どの区間の前半でもない。** 助走のあるコース
        // （`trackData` の `runUp` が正。137 本のうち 2 本ある）では、
        // 走り出しの位置がマイナスになり `currentPhase` が -1 になる。
        // そのまま `getPhaseStartEnd` に渡すと投げる（本家も同じ書き方で、
        // 同じところで落ちる）。-1 は下の「前半ではない」と同じ意味なので、
        // ここで返す。**値の出る組み合わせは 1 つも変わらない。**
        if (s.currentPhase < 0) return -1;
        const [start, end] = setting.getPhaseStartEnd(s.currentPhase);
        return s.simulation.startPosition < (start + end) / 2 ? s.currentPhase : -1;
      });
    case 'phase_firsthalf_random':
      return checkInRandom(scratch.areas, condition.type + condition.value, () =>
        initPhaseRandom(setting, areaRng, condition.value, 0.0, 0.5),
      );
    case 'phase_firstquarter_random':
      return checkInRandom(scratch.areas, condition.type + condition.value, () =>
        initPhaseRandom(setting, areaRng, condition.value, 0.0, 0.25),
      );
    case 'phase_laterhalf':
      return checkInRace(condition, (s) => {
        // 助走の途中は、どの区間の後半でもない（`phase_firsthalf` の注記）。
        if (s.currentPhase < 0) return -1;
        const [start, end] = setting.getPhaseStartEnd(s.currentPhase);
        return s.simulation.startPosition >= (start + end) / 2 ? s.currentPhase : -1;
      });
    case 'phase_laterhalf_random':
      return checkInRandom(scratch.areas, condition.type + condition.value, () =>
        initPhaseRandom(setting, areaRng, condition.value, 0.5, 1.0),
      );
    case 'phase_straight_random':
      return checkInRandom(scratch.areas, condition.type + condition.value, () =>
        initPhaseStraightRandom(setting, areaRng, condition.value, 0.0, 1.0),
      );
    case 'phase_first_half_straight_random':
      return checkInRandom(scratch.areas, condition.type + condition.value, () =>
        initPhaseStraightRandom(setting, areaRng, condition.value, 0.0, 0.5),
      );
    case 'phase_latter_half_straight_random':
      return checkInRandom(scratch.areas, condition.type + condition.value, () =>
        initPhaseStraightRandom(setting, areaRng, condition.value, 0.5, 1.0),
      );
    case 'phase_corner_random':
      return checkInRandom(scratch.areas, condition.type + condition.value, () =>
        initPhaseCornerRandom(setting, areaRng, condition.value),
      );
    case 'is_finalcorner_random':
      return withAssert(condition, '==', 1, () =>
        checkInRandom(scratch.areas, condition.type, () => initFinalCornerRandom(setting, areaRng)),
      );
    case 'is_finalstraight_random':
    case 'last_straight_random':
      return withAssert(condition, '==', 1, () =>
        checkInRandom(scratch.areas, condition.type, () => initFinalStraightRandom(setting, areaRng)),
      );
    case 'straight_random':
      return withAssert(condition, '==', 1, () =>
        checkInRandom(scratch.areas, condition.type, () => initStraightRandom(setting, areaRng)),
      );
    case 'is_last_straight':
      return withAssert(condition, '==', 1, () => (s) => s.isInFinalStraight());

    case 'phase':
      return checkInRace(condition, (s) => s.currentPhase);
    case 'phase_firstquarter': {
      const [start, end] = setting.getPhaseStartEnd(condition.value);
      const rangeEnd = start + (end - start) / 4.0;
      return checkInRaceBool(
        condition,
        (s) => s.simulation.position >= start && s.simulation.position <= rangeEnd,
      );
    }
    case 'is_finalcorner':
      return checkInRaceBool(condition, (s) => s.isAfterFinalCorner);
    case 'is_finalcorner_laterhalf':
      return withAssert(
        condition,
        '==',
        1,
        () => (s) => s.isInFinalStraight() || s.isInFinalCorner(0.5, 1.0),
      );
    case 'corner':
      return checkInRace(condition, (s) => s.cornerNumber);

    case 'is_activate_heal_skill':
      return withAssert(condition, '==', 1, () =>
        checkInRaceBool(condition, (s) => {
          const last = s.simulation.lastFrame;
          if (last === null) return false;
          return last.triggeredSkills.some((t) => t.heal !== null && t.heal > 0.0);
        }),
      );
    case 'is_activate_any_skill':
      return withAssert(condition, '==', 1, () =>
        checkInRaceBool(condition, (s) => {
          const last = s.simulation.lastFrame;
          if (last === null) return false;
          return last.triggeredSkills.length > 0;
        }),
      );

    case 'is_lastspurt':
      return checkInRaceBool(condition, (s) => isInSpurt(s));
    case 'lastspurt':
      return withAssert(
        condition,
        '==',
        2,
        () => (s) => isInSpurt(s) && s.simulation.spurtParameters!.speed === s.setting.maxSpurtSpeed,
      );


    case 'random_lot':
      return withAssert(condition, '==', null, () => {
        const result = setting.fixRandom
          ? true
          : condition.value > rng.stream('randomLot', skill.id).nextInt(100);
        return () => result;
      });

    /**
     * 当たり外れを 1 回だけ引き、そのスキルの中で使い回す条件。
     *
     * `random_lot` との違いは引く回数である。あちらは条件ごとに引き直すので、
     * 同じスキルに 2 つあれば 2 回引く。こちらは 1 回だけ引いて、どの条件も
     * 同じ出目と比べる。
     *
     * いま持っているのは「勝負師」「やまっけ」「鉄火のギャンブラー」の 3 つで、
     * どれも人気で二分された枝を持つ（人気 4 番以下なら 60%、3 番以内なら 30%
     * など）。ふだんは枝が人気で排他だが、「All-in!!」で人気条件が無視されると
     * 両方の枝が成り立ち、同じ出目と比べることが結果に効く。
     *
     * 本家（`SkillChecker.kt`）は 2026-09-28 に同じ扱いを入れた（それまでは条件ごと
     * 落とし、この 3 つは必ず発動していた）。本家はスキルごとに `CalculatedConditions`
     * を作るときに 1 回引く。こちらはスキル専用の乱数列から、最初に要ったときに 1 回引く。
     * 列が他と独立しているので、引く時機の違いは出目の分布にも他の乱数にも効かない。
     */
    case 'random_lot_shared':
      return withAssert(condition, '==', null, () => {
        if (setting.fixRandom) return ALWAYS;
        scratch.sharedLot ??= rng.stream('randomLotShared', skill.id).nextInt(100);
        const result = condition.value > scratch.sharedLot;
        return () => result;
      });

    case 'always':
      return withAssert(condition, '==', 1, () => ALWAYS);

    case 'is_last_straight_onetime':
      return withAssert(
        condition,
        '==',
        1,
        () => (s) => s.isInFinalStraight() && !s.isInFinalStraight(s.simulation.startPosition),
      );

    case 'is_move_lane':
    case 'change_order_onetime':
    case 'is_overtake':
    case 'blocked_front':
    case 'near_count':
    case 'near_infront_count':
    case 'is_surrounded':
    case 'temptation_opponent_count_behind':
    case 'change_order_up_middle':
    case 'change_order_up_end_after':
    case 'change_order_up_finalcorner_after':
    case 'overtake_target_no_order_up_time':
      return checkSpecialState(condition);

    case 'overtake_target_time':
    case 'blocked_front_continuetime':
    case 'blocked_side_continuetime':
    case 'infront_near_lane_time':
    case 'behind_near_lane_time':
    case 'behind_near_lane_time_set1':
      return checkSpecialState(condition, -1);

    case 'compete_fight_count':
      return checkInRaceBool(condition, (s) => s.simulation.competeFight);

    case 'is_other_character_activate_advantage_skill':
    case 'is_popularity_top_character_activate_advantage_skill':
      return withAssert(condition, '==', null, () => {
        const key = `is_other_character_activate_advantage_skill${condition.value}`;
        return (s) => (s.simulation.specialState[key] ?? 0) > 0;
      });

    /**
     * 同じスキルの別の枠が発動したか。値は枠の番号（`Invoke.index`）である。
     *
     * 見るのはその枠のクールダウンの ID で、枠が見つからなければスキル ID にする
     * （本家 SkillChecker.kt の 2026-11-16 の変更）。この条件を持つ枠のクールダウンの ID は
     * 「スキル ID-枠の番号」になる（`Invoke.coolDownId`）。1 番の枠はこの条件を持たないので
     * ID はスキル ID のままで、値が 1 なら以前の判定と同じ答えになる。
     * 2 以上の値は 2 番以降の枠の発動を見る。本家 2026-11-16 のデータでは「灰雪の冠」の
     * 3 番の枠が `==2` を持ち、2 番の枠（ID は「スキル ID-2」）の発動を待つ。
     */
    case 'is_activate_other_skill_detail':
      return withAssert(condition, '==', null, () => {
        const target = skill.invokes.find((invoke) => invoke.index === condition.value)?.coolDownId ?? skill.id;
        return (s) => s.simulation.coolDownMap.has(target);
      });

    case 'order':
      // フィールドが無いときは、本家と同じく満たしている前提にする。
      return (state) => {
        const order = state.order;
        if (order === null) return true;
        if (state.beforeStart) return false;
        return condition.check(order);
      };

    case 'order_rate': {
      const gateCount = base.track.gateCount;
      // 9 頭立てと 12 頭立ては注記の表だけ、それ以外の 2〜18 頭は式で延ばした境界で引く。
      // 延ばした頭数でも、表にある頭数と同じく出走前は満たさない扱いにする（下の beforeStart）。
      // docs/order-condition.md 2.2 節を参照。
      const resolved = orderRateBoundaryOf(condition.operator, condition.value, gateCount);
      if (resolved === undefined) {
        // 9 頭と 12 頭で注記の表に無い条件、1〜18 の整数でない頭数、未知の条件は、
        // 従来どおり満たしている前提にする。記録が skill-coverage.test.ts の番人になる。
        unsupportedConditions.add(`order_rate ${condition.operator} ${condition.value} (${gateCount}頭)`);
        return () => true;
      }
      const atLeast = resolved.boundary.atLeast;
      const atMost = resolved.boundary.atMost;
      return (state) => {
        const order = state.order;
        if (order === null) return true;
        if (state.beforeStart) return false;
        if (atLeast !== undefined) return order >= atLeast;
        if (atMost !== undefined) return order <= atMost;
        return true;
      };
    }

    /**
     * 距離差の条件。単位はスキルデータの注記から確定した。
     * バ身は constants.ts の bashinMeters で換算する。
     * フィールドが無いときは、順位条件と同じく満たしている前提にする。
     * 出走前は、全頭が同じ位置にいるせいで差が 0 になるので判定しない。
     */
    case 'distance_diff_top':
      return (s) => {
        const distance = s.distanceFromTop;
        if (distance === null) return true;
        if (s.beforeStart) return false;
        return condition.check(distance / bashinMeters);
      };

    case 'distance_diff_top_float':
      // 「先頭との距離×10m」。値は 0.1 m 単位である。
      return (s) => {
        const distance = s.distanceFromTop;
        if (distance === null) return true;
        if (s.beforeStart) return false;
        return condition.check(distance * 10);
      };

    case 'bashin_diff_infront':
      return (s) => {
        const distance = s.distanceToFront;
        if (distance === null) return true;
        if (s.beforeStart) return false;
        // 前に誰もいなければ差は定義できない。先頭にいるということなので満たさない。
        if (!Number.isFinite(distance)) return false;
        return condition.check(distance / bashinMeters);
      };

    case 'bashin_diff_behind':
      return (s) => {
        const distance = s.distanceToBehind;
        if (distance === null) return true;
        if (s.beforeStart) return false;
        if (!Number.isFinite(distance)) return false;
        return condition.check(distance / bashinMeters);
      };

    case 'distance_diff_rate':
      // 注記の「相対位置」。先頭を 0、最後方を 100 とする。
      return (s) => {
        const rate = s.distanceDiffRate;
        if (rate === null) return true;
        if (s.beforeStart) return false;
        return condition.check(rate);
      };

    case 'post_number':
      return checkInRace(condition, (s) => s.simulation.postNumber);
    case 'furlong':
      return checkInRace(condition, (s) => Math.trunc(s.simulation.startPosition / 200.0));

    case 'is_used_skill_id':
    case 'is_used_skill_id_with_detail_one':
      return (s) => s.simulation.coolDownMap.has(String(condition.value));

    // 本家 2ddc3fdb（2026-11-30）。全開スパートに入っているか（calculator.ts の fullSpurt）。
    case 'is_run_at_full_speed':
      return checkInRaceBool(condition, (s) => s.simulation.fullSpurt);

    case 'run_at_full_speed_random':
      return checkInRaceBool(condition, (s) => {
        const position = s.simulation.fullSpurtRandomPosition.get(skill.id);
        if (position === undefined) return false;
        return s.simulation.startPosition >= position;
      });

    default:
      if (!(condition.type in ignoreConditions)) {
        unsupportedConditions.add(condition.type);
      }
      return null;
  }
}

/** 0: 直線でない 1: スタンド前 2: スタンドの向こう */
function getStraightFrontType(state: RaceState, position = state.simulation.position): number {
  const straights = state.setting.trackDetail.straights;
  for (let i = 0; i < straights.length; i++) {
    const straight = straights[straights.length - 1 - i]!;
    if (position >= straight.start && position <= straight.end) {
      return i % 2 === 0 ? 1 : 2;
    }
  }
  return 0;
}

function isInSpurt(state: RaceState): boolean {
  const spurtParameters = state.simulation.spurtParameters;
  if (spurtParameters === null) return false;
  return spurtParameters.distance + state.simulation.position >= state.setting.courseLength;
}

function randomRate(randomPosition: RandomPosition, rng: Rng): number {
  switch (randomPosition) {
    case 'RANDOM':
      return rng.nextDouble();
    case 'FASTEST':
      return 0.0;
    case 'FAST':
      return 0.25;
    case 'MIDDLE':
      return 0.5;
    case 'SLOW':
      return 0.75;
    case 'SLOWEST':
      return 0.98;
  }
}

function chooseRandom(
  setting: DerivedSetting,
  rng: Rng,
  zoneStart: number,
  zoneEnd: number,
): RandomEntry[] {
  const rate = randomRate(setting.base.randomPosition, rng);
  const start = Math.min(rate * (zoneEnd - zoneStart) + zoneStart, zoneEnd - 2.0);
  const end = Math.min(start + 10.0, zoneEnd);
  return [{ start, end }];
}

function chooseRandomFromEntries(
  setting: DerivedSetting,
  rng: Rng,
  entries: readonly (readonly [number, number])[],
): RandomEntry[] {
  if (entries.length === 0) return [];
  const total = entries.reduce((sum, [s, e]) => sum + (e - s), 0);
  const rate = randomRate(setting.base.randomPosition, rng);
  let startInArea = rate * total;
  for (const [entryStart, entryEnd] of entries) {
    if (startInArea < entryEnd - entryStart) {
      const start = Math.min(entryStart + startInArea, entryEnd - 2.0);
      const end = Math.min(start + 10.0, entryEnd);
      return [{ start, end }];
    }
    startInArea -= entryEnd - entryStart;
  }
  return [];
}

function initCornerRandom(setting: DerivedSetting, rng: Rng, value: number): RandomEntry[] {
  const all = setting.trackDetail.corners;
  const corners: (Corner | null)[] = all.slice(Math.max(0, all.length - 4));
  while (corners.length < 4) corners.unshift(null);
  const corner = corners[value - 1];
  if (corner === null || corner === undefined) return [];
  return chooseRandom(setting, rng, corner.start, corner.end);
}

function initAllCornerRandom(setting: DerivedSetting, rng: Rng): RandomEntry[] {
  const corners = setting.trackDetail.corners;
  const triggers: RandomEntry[] = [];
  for (let i = 0; i < 2; i++) {
    if (corners.length === 0) break;
    const corner = corners[rng.nextInt(corners.length)]!;
    triggers.push(logTrigger(rng, corner.start, corner.start + corner.length));
  }
  triggers.sort((a, b) => a.start - b.start);
  return triggers;
}

function logTrigger(rng: Rng, min: number, max: number): RandomEntry {
  const actualMax = Math.max(min, max - 10.0);
  const start = min + rng.nextDouble() * (actualMax - min);
  return { start, end: start + 10.0 };
}

function initStraightRandom(setting: DerivedSetting, rng: Rng): RandomEntry[] {
  const straights = setting.trackDetail.straights;
  if (straights.length === 0) return [];
  const straight = straights[rng.nextInt(straights.length)]!;
  return chooseRandom(setting, rng, straight.start, straight.end);
}

function initSlopeRandom(setting: DerivedSetting, rng: Rng, up: boolean): RandomEntry[] {
  const slopes = setting.trackDetail.slopes.filter((s) => (s.slope > 0 && up) || (s.slope < 0 && !up));
  const slope = rng.pick(slopes);
  if (slope === undefined) return [];
  return chooseRandom(setting, rng, slope.start, slope.end);
}

function initSlopeRandomLaterHalf(setting: DerivedSetting, rng: Rng, up: boolean): RandomEntry[] {
  const half = setting.courseLength / 2.0;
  const slopes = setting.trackDetail.slopes.filter(
    (s) => s.end > half && ((s.slope > 0 && up) || (s.slope < 0 && !up)),
  );
  const slope = rng.pick(slopes);
  if (slope === undefined) return [];
  return chooseRandom(setting, rng, Math.max(slope.start, half), slope.end);
}

function initPhaseRandom(
  setting: DerivedSetting,
  rng: Rng,
  phase: number,
  startRate: number,
  endRate: number,
): RandomEntry[] {
  const [zoneStart, zoneEnd] = setting.getPhaseStartEnd(phase);
  const zoneLength = zoneEnd - zoneStart;
  return chooseRandom(
    setting,
    rng,
    zoneStart + zoneLength * startRate,
    zoneEnd - zoneLength * (1 - endRate),
  );
}

function initFinalCornerRandom(setting: DerivedSetting, rng: Rng): RandomEntry[] {
  const corners = setting.trackDetail.corners;
  if (corners.length === 0) return [];
  const finalCorner = corners[corners.length - 1]!;
  return chooseRandom(setting, rng, finalCorner.start, finalCorner.end);
}

function initPhaseStraightRandom(
  setting: DerivedSetting,
  rng: Rng,
  phase: number,
  startRate: number,
  endRate: number,
): RandomEntry[] {
  const [phaseStart, phaseEnd] = setting.getPhaseStartEnd(phase);
  const phaseLength = phaseEnd - phaseStart;
  const areaStart = phaseStart + phaseLength * startRate;
  const areaEnd = phaseEnd - phaseLength * (1 - endRate);
  const candidates: [number, number][] = [];
  for (const straight of setting.trackDetail.straights as readonly Straight[]) {
    if (straight.end < areaStart || straight.start > areaEnd) continue;
    candidates.push([Math.max(straight.start, areaStart), Math.min(straight.end, areaEnd)]);
  }
  return chooseRandomFromEntries(setting, rng, candidates);
}

function initPhaseCornerRandom(setting: DerivedSetting, rng: Rng, phase: number): RandomEntry[] {
  const [phaseStart, phaseEnd] = setting.getPhaseStartEnd(phase);
  const candidates: [number, number][] = [];
  for (const corner of setting.trackDetail.corners) {
    if (corner.end < phaseStart || corner.start > phaseEnd) continue;
    candidates.push([Math.max(corner.start, phaseStart), Math.min(corner.end, phaseEnd)]);
  }
  return chooseRandomFromEntries(setting, rng, candidates);
}

function initFinalStraightRandom(setting: DerivedSetting, rng: Rng): RandomEntry[] {
  const corners = setting.trackDetail.corners;
  if (corners.length === 0) return [];
  const finalCorner = corners[corners.length - 1]!;
  return chooseRandom(setting, rng, finalCorner.end, setting.courseLength);
}

export { horseLane };
