interface OpenVideoWithDurationArgs {
  path: string;
  getDuration: (path: string) => Promise<number | null>;
  onOpen: (path: string) => void;
  onDuration: (durationSeconds: number | null) => void;
}

export async function openVideoWithDuration({
  path,
  getDuration,
  onOpen,
  onDuration,
}: OpenVideoWithDurationArgs): Promise<void> {
  onOpen(path);
  try {
    onDuration(await getDuration(path));
  } catch {
    onDuration(null);
  }
}
