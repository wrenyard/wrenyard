import type { ReactNode } from 'react';
import { BOT_AVATAR_SHAPES, type BotAvatarShape } from '@wrenyard/protocol/agent';

export interface BotAvatarShapeMeta {
  id: BotAvatarShape;
  label: string;
}

export const BOT_AVATAR_SHAPE_LABELS: Readonly<Record<BotAvatarShape, string>> = {
  wren: '啾啾',
  beak: '鸟喙',
  owl: '猫头鹰',
  spark: '星火',
  anvil: '铁砧',
  compass: '罗盘',
  prism: '棱镜',
  orbit: '轨道',
  grid: '网格',
  beacon: '灯塔',
  sprout: '嫩芽',
  quill: '羽笔',
};

export const BOT_AVATAR_SHAPE_LIST: readonly BotAvatarShapeMeta[] = BOT_AVATAR_SHAPES.map((shape) => ({
  id: shape,
  label: BOT_AVATAR_SHAPE_LABELS[shape],
}));

const ACCENT = 'var(--bot-avatar-accent)';

/**
 * Twelve pure-vector Wrenyard geometric emblems on a `0 0 32 32` canvas.
 * Primary planes inherit `currentColor`; secondary facets use `--bot-avatar-accent`
 * so every shape adapts cleanly to all 10 light/dark calibrated palettes.
 */
export const BOT_AVATAR_SHAPE_GLYPHS: Readonly<Record<BotAvatarShape, () => ReactNode>> = {
  // 啾啾：极简几何鹪鹩侧影（圆身、翘尾、三角喙与叠层翼面）
  wren: () => (
    <>
      <path d="M9 17.5A7.5 7.5 0 0 1 22.8 13.4L26.5 15L22.6 17A7.5 7.5 0 0 1 9 17.5Z" fill="currentColor" />
      <path d="M5.5 12L11.5 14.5L9.5 19.2Z" fill={ACCENT} />
      <path d="M12.5 18.2A4.8 4.8 0 0 0 20.4 18.8L15.2 15.2Z" fill={ACCENT} opacity="0.72" />
      <circle cx="19.6" cy="13.4" r="1.25" fill="var(--surface-canvas)" />
    </>
  ),

  // 鸟喙：锐利双折面几何鸟喙与冠羽
  beak: () => (
    <>
      <path d="M7.5 9.5L25 14.5L13.5 17.5L7.5 9.5Z" fill="currentColor" />
      <path d="M13.5 17.5L23.5 16.2L15 23.5L11 20Z" fill={ACCENT} />
      <path d="M7.5 13L12.5 18.5L7.5 22.5Z" fill="currentColor" opacity="0.85" />
      <circle cx="13.2" cy="13.2" r="1.2" fill="var(--surface-canvas)" />
    </>
  ),

  // 猫头鹰：对称几何面具、耳羽、双瞳与菱形喙
  owl: () => (
    <>
      <path d="M7.5 9.5L12.5 12.2H19.5L24.5 9.5V20.5A5.5 5.5 0 0 1 19 26H13A5.5 5.5 0 0 1 7.5 20.5V9.5Z" fill={ACCENT} opacity="0.28" />
      <path d="M7.5 8.5L13 12.2H19L24.5 8.5L23 14.5H9L7.5 8.5Z" fill="currentColor" />
      <circle cx="12" cy="17.2" r="3.4" fill="currentColor" />
      <circle cx="20" cy="17.2" r="3.4" fill="currentColor" />
      <circle cx="12" cy="17.2" r="1.35" fill="var(--surface-canvas)" />
      <circle cx="20" cy="17.2" r="1.35" fill="var(--surface-canvas)" />
      <path d="M16 19.6L18.2 22.3L16 25L13.8 22.3Z" fill={ACCENT} />
    </>
  ),

  // 星火：四角几何星芒与伴星点缀
  spark: () => (
    <>
      <path d="M16 5.5C16.7 11.4 18.6 13.3 24.5 14C18.6 14.7 16.7 16.6 16 22.5C15.3 16.6 13.4 14.7 7.5 14C13.4 13.3 15.3 11.4 16 5.5Z" fill="currentColor" />
      <path d="M23 19.5C23.3 21.8 24.2 22.7 26.5 23C24.2 23.3 23.3 24.2 23 26.5C22.7 24.2 21.8 23.3 19.5 23C21.8 22.7 22.7 21.8 23 19.5Z" fill={ACCENT} />
      <circle cx="9.2" cy="22.8" r="1.6" fill={ACCENT} />
    </>
  ),

  // 铁砧：工坊锻造铁砧轮廓与锻火菱晶
  anvil: () => (
    <>
      <path d="M6.5 13H24.5V16.8C22.2 17.2 20.6 18.3 19.8 20H12.2C11.4 18.2 9.4 17 6.5 16.5V13Z" fill="currentColor" />
      <path d="M11 20H21L23.5 24.5H8.5L11 20Z" fill={ACCENT} />
      <path d="M16 6.5L18.2 9.2L16 11.4L13.8 9.2Z" fill={ACCENT} />
    </>
  ),

  // 罗盘：几何外环与双色指针菱针
  compass: () => (
    <>
      <circle cx="16" cy="16" r="10.2" fill="none" stroke={ACCENT} strokeWidth="2" />
      <path d="M16 8.5L19.2 16L16 17.5L12.8 16Z" fill="currentColor" />
      <path d="M16 23.5L19.2 16L16 14.5L12.8 16Z" fill={ACCENT} />
      <circle cx="16" cy="16" r="1.5" fill="var(--surface-canvas)" />
    </>
  ),

  // 棱镜：切面几何三角棱镜与折射光面
  prism: () => (
    <>
      <path d="M16 6.5L6.5 24H16V6.5Z" fill="currentColor" />
      <path d="M16 6.5L25.5 24H16V6.5Z" fill={ACCENT} />
      <path d="M16 14.5L10.5 24H21.5L16 14.5Z" fill="currentColor" opacity="0.24" />
    </>
  ),

  // 轨道：核心星体、倾斜轨道环与双卫星节点
  orbit: () => (
    <>
      <ellipse
        cx="16"
        cy="16"
        rx="11"
        ry="5.2"
        transform="rotate(-28 16 16)"
        fill="none"
        stroke={ACCENT}
        strokeWidth="2.1"
      />
      <circle cx="16" cy="16" r="4.4" fill="currentColor" />
      <circle cx="24.2" cy="11.6" r="2.2" fill="currentColor" />
      <circle cx="8.2" cy="20.6" r="1.7" fill={ACCENT} />
    </>
  ),

  // 网格：2×2 模块化工坊拼块
  grid: () => (
    <>
      <rect x="6.5" y="6.5" width="8.2" height="8.2" rx="2.2" fill="currentColor" />
      <rect x="17.3" y="6.5" width="8.2" height="8.2" rx="2.2" fill={ACCENT} />
      <rect x="6.5" y="17.3" width="8.2" height="8.2" rx="2.2" fill={ACCENT} />
      <rect x="17.3" y="17.3" width="8.2" height="8.2" rx="2.2" fill="currentColor" />
    </>
  ),

  // 灯塔：几何塔身、灯室与双侧光束
  beacon: () => (
    <>
      <path d="M12.5 13H19.5L21.5 25H10.5L12.5 13Z" fill="currentColor" />
      <path d="M16 6.5L20 11H12L16 6.5Z" fill={ACCENT} />
      <rect x="13" y="17.5" width="6" height="2.4" rx="1" fill="var(--surface-canvas)" opacity="0.85" />
      <path d="M6.5 9.2L10.8 11.4L9.8 13.3L5.5 11.1Z" fill={ACCENT} />
      <path d="M25.5 9.2L21.2 11.4L22.2 13.3L26.5 11.1Z" fill={ACCENT} />
    </>
  ),

  // 嫩芽：中轴茎干与双叶几何叶片
  sprout: () => (
    <>
      <path d="M16 15.5C16 10.4 19.6 7.5 25 7.5C25 13 21.8 16.5 16 16.5Z" fill="currentColor" />
      <path d="M16 18C16 13.4 12.6 10.5 7.5 10.5C7.5 15.4 10.6 18.8 16 18.8Z" fill={ACCENT} />
      <rect x="14.9" y="14.5" width="2.2" height="10.5" rx="1.1" fill="currentColor" />
      <path d="M11 25H21" stroke={ACCENT} strokeWidth="2.2" strokeLinecap="round" />
    </>
  ),

  // 羽笔：斜置几何羽笔与笔尖墨滴
  quill: () => (
    <>
      <path d="M24.2 7.2C18.5 7.4 13.4 10.6 10.8 16.2L9 23L15.8 21.2C21.4 18.6 24.6 13.5 24.2 7.2Z" fill="currentColor" />
      <path d="M11.6 20.4L21.2 10.8" stroke="var(--surface-canvas)" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M8.5 23.5L11.2 21.2L10.2 24.5L7.4 25.2Z" fill={ACCENT} />
      <circle cx="15.5" cy="24.2" r="1.4" fill={ACCENT} />
    </>
  ),
};
