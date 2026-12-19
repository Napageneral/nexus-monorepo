import type {
  MemoryReviewSearchResult,
  MemoryReviewEntityDetail,
} from "../types.ts";

export type DirectoryProps = {
  loading: boolean;
  error: string | null;
  searchQuery: string;
  searchResult: MemoryReviewSearchResult | null;
  detailLoading: boolean;
  detailEntity: MemoryReviewEntityDetail | null;
  selectedEntityId: string | null;
  onSearchQueryChange: (value: string) => void;
  onSearch: () => void;
  onEntitySelect: (entityId: string) => void;
  onBack: () => void;
};
