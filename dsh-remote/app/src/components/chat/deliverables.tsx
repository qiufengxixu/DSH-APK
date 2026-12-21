import { Pressable, View } from 'react-native';
import { Text } from '../../primitives/text';
import { formatFileSize } from '../../lib/download-history';
import { fileNameFromPath, isImagePath } from '../../lib/session-files';
import { RemoteImage, useSessionFiles } from './session-files';
import { SaveButton, useFileSize, useSaveDownload } from './download-action';

/**
 * The files a turn delivered. Each row owns its own `useSaveDownload()`: one
 * hook for the whole card meant saving the first file marked every row as
 * 「保存中」 and disabled the rest, so the second file could never be saved.
 */
export function Deliverables({ files, title = "交付文件" }: { title?: string; files: { path: string; label?: string }[] }) {
  const { open } = useSessionFiles();
  return <View className="mx-4 my-2 gap-2 rounded-2xl border border-border bg-surface p-3">
    <Text className="text-sm font-medium text-foreground">{title}</Text>
    {files.map((file, i) => <DeliverableRow key={file.path + i} file={file} open={open} />)}
  </View>;
}

function DeliverableRow({
  file,
  open,
}: {
  file: { path: string; label?: string };
  open: (path: string) => void;
}) {
  const { save, busy } = useSaveDownload();
  // 保存前就能看到多大：一次 `Range: bytes=0-0` 的请求，只花一个字节。
  const size = useFileSize({ kind: 'path', path: file.path });
  const sizeLabel = formatFileSize(size);
  // The saved file is always named after the path; the label is a description
  // shown under it, never a file name.
  const name = fileNameFromPath(file.path);
  return <View>
    {isImagePath(file.path) ? <RemoteImage image={{ url: file.path, name }} /> : null}
    <View className="flex-row items-center gap-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={'打开 ' + name + (sizeLabel ? '，' + sizeLabel : '')}
        onPress={() => open(file.path)}
        className="min-h-12 min-w-0 flex-1 justify-center py-2"
      >
        <Text className="text-sm leading-5 text-primary">{name}</Text>
        <Text numberOfLines={2} className="text-xs text-muted">
          {(sizeLabel ? sizeLabel + ' · ' : '') + (file.label ?? file.path)}
        </Text>
      </Pressable>
      <SaveButton
        busy={busy}
        downloadKey={file.path}
        downloadName={name}
        onPress={() => void save({ kind: 'path', path: file.path, name })}
      />
    </View>
  </View>;
}
