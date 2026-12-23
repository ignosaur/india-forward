export const CATEGORY_IDS = [
  'technology',
  'science-space',
  'humanitarian',
  'climate',
  'infrastructure',
  'culture-society',
] as const;

export type CategoryId = (typeof CATEGORY_IDS)[number];

export interface CategoryMeta {
  id: CategoryId;
  label: string;
  shortLabel: string;
  description: string;
  accentHex: string;
  badgeClass: string;
  dotClass: string;
  borderClass: string;
}

export const CATEGORIES: Record<CategoryId, CategoryMeta> = {
  technology: {
    id: 'technology',
    label: 'Technology & AI',
    shortLabel: 'Tech & AI',
    description:
      'Digital public infrastructure, semiconductors, deep-tech research, open-source engineering, and inclusive software built in India.',
    accentHex: '#1D4ED8',
    badgeClass: 'bg-[#E8F0FE] text-[#1E3A8A] border-[#BFDBFE]',
    dotClass: 'bg-[#2563EB]',
    borderClass: 'border-t-[#2563EB]',
  },
  'science-space': {
    id: 'science-space',
    label: 'Science & Space',
    shortLabel: 'Science & Space',
    description:
      'ISRO missions, global scientific collaborations, biomedical breakthroughs, fundamental research, and frontier discoveries.',
    accentHex: '#5B21B6',
    badgeClass: 'bg-[#F3E8FF] text-[#4C1D95] border-[#DDD6FE]',
    dotClass: 'bg-[#6D28D9]',
    borderClass: 'border-t-[#6D28D9]',
  },
  humanitarian: {
    id: 'humanitarian',
    label: 'Humanitarian & Health',
    shortLabel: 'Humanitarian',
    description:
      'Affordable life-saving medicine, public health milestones, assistive mobility, grassroots education, and community dignity.',
    accentHex: '#B45309',
    badgeClass: 'bg-[#FEF3C7] text-[#92400E] border-[#FDE68A]',
    dotClass: 'bg-[#D97706]',
    borderClass: 'border-t-[#D97706]',
  },
  climate: {
    id: 'climate',
    label: 'Climate & Nature',
    shortLabel: 'Climate & Nature',
    description:
      'Clean energy scale-ups, wildlife recovery, watershed restoration, biodiversity protection, and sustainable agriculture.',
    accentHex: '#0F5C52',
    badgeClass: 'bg-[#E3F5F1] text-[#0F5C52] border-[#B2E2D8]',
    dotClass: 'bg-[#0F766E]',
    borderClass: 'border-t-[#0F766E]',
  },
  infrastructure: {
    id: 'infrastructure',
    label: 'Infrastructure & Mobility',
    shortLabel: 'Infrastructure',
    description:
      'Engineering feats, clean mass transit, all-weather regional connectivity, rural broadband, and civic modernization.',
    accentHex: '#0E7490',
    badgeClass: 'bg-[#E0F2FE] text-[#155E75] border-[#BAE6FD]',
    dotClass: 'bg-[#0891B2]',
    borderClass: 'border-t-[#0891B2]',
  },
  'culture-society': {
    id: 'culture-society',
    label: 'Culture & Global Milestones',
    shortLabel: 'Culture & Society',
    description:
      'UNESCO heritage preservation, sporting excellence, artistic revival, literature, and quiet stories of human mastery.',
    accentHex: '#9D174D',
    badgeClass: 'bg-[#FCE7F3] text-[#831843] border-[#FBCFE8]',
    dotClass: 'bg-[#BE185D]',
    borderClass: 'border-t-[#BE185D]',
  },
};

export const CATEGORY_LIST: CategoryMeta[] = CATEGORY_IDS.map((id) => CATEGORIES[id]);

export function getCategoryMeta(id: string): CategoryMeta {
  return CATEGORIES[id as CategoryId] ?? CATEGORIES.technology;
}
