/**
 * 截图与贴图共用的水印面板 UI。
 *
 * 背景：原来截图（ShotPage）和贴图（PinPage）各写一份水印面板，行为/文案容易漂移。
 * 现在两边共用本组件 + annot.ts 的 WmLayer 模型，保证"标注工具"行为完全一致。
 *
 * - 图层条 / 模式 / 资源 / 文字 / 颜色 / 清除 / 提示：本组件统一渲染；
 * - 数值参数区：截图用 StyleNum、贴图用 range，由父组件通过 renderNums 注入，
 *   以复用两边既有 CSS，零视觉回归。
 * - 所有类名统一走 .an-* 样式（annotator.css / annot.css）。
 */
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import type { WatermarkAsset } from "../../types";
import type { WmLayer } from "../../pages/shot/annot";
import type { WatermarkTone } from "../../lib/watermark-builtin";
import SelectField from "../SelectField";

export type WmPanelPatch = Partial<{
  mode: "tile" | "single";
  text: string;
  size: number;
  color: string;
  alpha: number;
  angle: number;
  gapX: number;
  gapY: number;
  image: string | undefined;
  assetId: string | undefined;
  tone: WatermarkTone;
}>;

export interface WmEffParams {
  mode: "tile" | "single";
  text: string;
  size: number;
  color: string;
  alpha: number;
  angle: number;
  gapX: number;
  gapY: number;
  image?: string;
  assetId?: string;
  tone?: WatermarkTone;
}

export interface WatermarkPanelProps {
  /** 追加到根节点的额外类名（如贴图的 pin-float 定位类） */
  extraClass?: string;
  /** 根节点 pointerdown 拦截（贴图面板需要，避免触发画布手势） */
  onRootPointerDown?: (e: ReactPointerEvent<HTMLDivElement>) => void;
  layers: WmLayer[];
  selId: string | null;
  selWm: WmLayer | null;
  assets: WatermarkAsset[];
  /** 当前生效参数（选中层优先，否则模板值） */
  eff: WmEffParams;
  labels: {
    tile: string;
    single: string;
    resource: string;
    customText: string;
    text: string;
    color: string;
    /** 内置徽标用色三档 */
    tone?: string;
    toneAuto?: string;
    toneInk?: string;
    toneWhite?: string;
    clearAll: string;
    hint: string;
  };
  /** 预设色板；白色色值用于加浅底描边样式 */
  presetColors: readonly string[];
  lightSwatch: string;
  /** 数值参数区（截图 StyleNum / 贴图 range），由父组件注入以复用各自 CSS */
  renderNums: () => ReactNode;
  onSelectLayer: (id: string) => void;
  onAddLayer: () => void;
  onRemoveLayer: (id: string) => void;
  onClearAll: () => void;
  onApply: (patch: WmPanelPatch) => void;
  onChooseAsset: (id: string) => void;
}

export default function WatermarkPanel({
  extraClass = "",
  onRootPointerDown,
  layers,
  selId,
  selWm,
  assets,
  eff,
  labels,
  presetColors,
  lightSwatch,
  renderNums,
  onSelectLayer,
  onAddLayer,
  onRemoveLayer,
  onClearAll,
  onApply,
  onChooseAsset,
}: WatermarkPanelProps) {
  const tone = eff.tone ?? "auto";
  /** 只有内置单色矢量徽标能换色；用户自制图片 / 文字水印不显示这一行 */
  const tintable = !!eff.image && !!eff.assetId && eff.assetId.startsWith("builtin:");
  const toneOptions: { value: WatermarkTone; label: string }[] = [
    { value: "auto", label: labels.toneAuto ?? "自动" },
    { value: "ink", label: labels.toneInk ?? "深墨" },
    { value: "white", label: labels.toneWhite ?? "白色" },
  ];
  return (
    <div className={`an-wm-panel${extraClass ? ` ${extraClass}` : ""}`} onPointerDown={onRootPointerDown}>
      {/* 图层编号：+ 叠加，编号切换要编辑的那层 */}
      <div className="an-wm-layers">
        <div className="an-wm-layer-chips">
          {layers.map((l, i) => (
            <button
              key={l.id}
              type="button"
              className={`an-wm-layer${l.id === selId ? " active" : ""}`}
              onClick={() => onSelectLayer(l.id)}
              title={l.text || "图片"}
            >
              {i + 1}
            </button>
          ))}
          <button
            type="button"
            className="an-wm-add"
            onClick={onAddLayer}
            title="再叠加一层水印"
          >
            +
          </button>
        </div>
        {selWm && (
          <button
            type="button"
            className="an-wm-del"
            onClick={() => onRemoveLayer(selWm.id)}
          >
            {"删除本层"}
          </button>
        )}
      </div>

      {/* 平铺 / 单个模式 */}
      <div className="an-wm-modes">
        <button
          type="button"
          className={`an-mode-btn${eff.mode === "tile" ? " active" : ""}`}
          onClick={() => onApply({ mode: "tile" })}
        >
          {labels.tile}
        </button>
        <button
          type="button"
          className={`an-mode-btn${eff.mode === "single" ? " active" : ""}`}
          onClick={() => onApply({ mode: "single" })}
        >
          {labels.single}
        </button>
      </div>

      {/* 资源下拉（文字 / 图片水印，与设置资源库共用） */}
      <label className="an-wm-text-row">
        <span>{labels.resource}</span>
        <SelectField
          className="an-font-select"
          value={eff.assetId ?? "custom"}
          onChange={(value) => onChooseAsset(value)}
          ariaLabel={labels.resource}
          variant="annot"
          options={[
            { value: "custom", label: labels.customText },
            ...assets.map((a) => ({
              value: a.id,
              label: `${a.kind === "image" ? "[图片] " : "[文字] "}${a.name}`,
            })),
          ]}
        />
      </label>

      {/* 内置徽标用色：自动跟随底图亮度，也可手动锁定深墨 / 白（用户自制图片不显示） */}
      {tintable && (
        <div className="an-wm-modes">
          <span className="an-wm-mode-label">{labels.tone ?? "颜色"}</span>
          {toneOptions.map((o) => (
            <button
              key={o.value}
              type="button"
              className={`an-mode-btn${tone === o.value ? " active" : ""}`}
              onClick={() => onApply({ tone: o.value })}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}

      {/* 文字水印：文字内容与颜色（图片水印时隐藏） */}
      {!eff.image && (
        <label className="an-wm-text-row">
          <span>{labels.text}</span>
          <input
            className="an-wm-text"
            value={eff.text}
            onChange={(e) => onApply({ text: e.target.value })}
          />
        </label>
      )}
      {!eff.image && (
        <div className="an-wm-colors">
          {presetColors.map((c) => (
            <button
              key={c}
              type="button"
              className={`an-swatch${c.toUpperCase() === lightSwatch.toUpperCase() ? " an-swatch-light" : ""}${eff.color.toLowerCase() === c.toLowerCase() ? " active" : ""}`}
              style={{ background: c }}
              title={c}
              aria-label={c}
              onClick={() => onApply({ color: c })}
            />
          ))}
          <input
            className="an-color-input"
            type="color"
            value={eff.color}
            aria-label={labels.color}
            onChange={(e) => onApply({ color: e.target.value })}
          />
        </div>
      )}

      {/* 数值参数区（父组件注入） */}
      {renderNums()}

      {/* 清除全部 */}
      <div className="an-wm-modes">
        <button type="button" className="an-mode-btn" onClick={onClearAll}>
          {labels.clearAll}
        </button>
      </div>
      <div className="an-wm-hint">{labels.hint}</div>
    </div>
  );
}

