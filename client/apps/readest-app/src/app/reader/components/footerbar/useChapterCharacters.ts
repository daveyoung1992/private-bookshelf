import { useReaderProgressStore } from '@/store/readerProgressStore';

export function useChapterCharacters(
  bookKey: string,
  bookId: string | undefined,
  onSetActionTab: (tab: 'people') => void,
) {
  const chapterIndex = useReaderProgressStore(state => state.progresses[bookKey]?.index);
  const canShowCharacters = !!bookId && chapterIndex !== undefined && Number.isInteger(chapterIndex) && chapterIndex >= 0;

  const showCharacters = () => {
    if (!canShowCharacters) return;
    onSetActionTab('people');
    window.dispatchEvent(new CustomEvent('pbs:characters', {
      detail: { bookId, chapterIndex },
    }));
  };

  return { canShowCharacters, showCharacters };
}
