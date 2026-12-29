/**
 * Expert pictures shared by the member picker (RosterPicker.vue) and the 专家 page (ExpertsPage.vue): the built-in
 * 3:4 cards offered under 官方, the source of a saved portrait, and cutting an uploaded picture to the cards' size so it
 * stays small enough to be kept inline with the preset (专属).
 */
import { icon_url } from "./icon-url.js";
import { t } from "./i18n.js";

const PORTRAIT_WIDTH = 512, PORTRAIT_HEIGHT = 683, MAX_PORTRAIT = 160000, PORTRAIT_QUALITIES = [0.85, 0.75, 0.6, 0.45];

/** The built-in cards in display order: `{ label, value }`, value being the picture's name under /icons. */
export function builtin_cards() {
  return [t("主持人"), t("产品经理"), t("架构师"), t("前端工程师"), t("测试质检"), t("安全审查"), t("UI 设计师"), t("3D 设计师"), t("文案编辑"), t("技术调研"), t("数据顾问"), t("通用助手"), t("独立评审"), t("运维工程师"), t("运营策划"), t("算法研究员")]
    .map((label, index) => ({ label, value: `card-${String(index + 1).padStart(2, "0")}` }));
}

/** A portrait's picture source: a built-in card, an uploaded picture, or "" for the platform's pet. */
export const portrait_src = (portrait) => !portrait ? "" : portrait.startsWith("data:") ? portrait : icon_url(`/icons/${portrait}.webp`);

/** Whether a portrait is an uploaded (专属) picture rather than a built-in card. */
export const custom_portrait = (portrait) => typeof portrait === "string" && portrait.startsWith("data:") ? portrait : "";

/** Cut an uploaded picture to 3:4 around its centre and compress it under 160 KB; throws with the reason when it cannot. */
export async function encode_portrait(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.max(PORTRAIT_WIDTH / bitmap.width, PORTRAIT_HEIGHT / bitmap.height);
  const canvas = Object.assign(document.createElement("canvas"), { width: PORTRAIT_WIDTH, height: PORTRAIT_HEIGHT });
  canvas.getContext("2d").drawImage(bitmap, (PORTRAIT_WIDTH - bitmap.width * scale) / 2, (PORTRAIT_HEIGHT - bitmap.height * scale) / 2, bitmap.width * scale, bitmap.height * scale);
  const encoded = PORTRAIT_QUALITIES.map((quality) => canvas.toDataURL("image/webp", quality)).find((url) => url.startsWith("data:image/webp") && url.length <= MAX_PORTRAIT);
  if (!encoded) throw new Error(t("图片压缩后仍超过 160 KB"));
  return encoded;
}
