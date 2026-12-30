import React, {useContext} from 'react';
import {View} from 'react-native';

import {observer} from 'mobx-react';
import {ProgressBar, Text} from 'react-native-paper';

import {useTheme} from '../../hooks';
import {asrStore} from '../../store';
import {L10nContext, formatBytes} from '../../utils';
import {t} from '../../locales';
import {
  ASR_DISK_HEADROOM_FACTOR,
  ASR_INSUFFICIENT_STORAGE,
  ASR_TINYASR_PACK,
} from '../../services/asr';

import {createStyles} from './styles';

const MB = 1024 * 1024;

interface TinyAsrModelRowProps {
  testIDPrefix: string;
}

/** The TinyASR pack's name, size and download status, for a setup sheet. */
export const TinyAsrModelRow: React.FC<TinyAsrModelRowProps> = observer(
  ({testIDPrefix}) => {
    const theme = useTheme();
    const styles = createStyles({theme});
    const l10n = useContext(L10nContext);
    const strings = l10n.voiceMode;
    const bytes = ASR_TINYASR_PACK.estimatedBytes;
    const state = asrStore.tinyAsrState;
    const lowDisk =
      state === 'error' && asrStore.tinyAsrError === ASR_INSUFFICIENT_STORAGE;

    const renderStatus = () => {
      if (state === 'ready') {
        return (
          <Text variant="bodySmall" style={styles.installed}>
            {strings.installedLabel}
          </Text>
        );
      }
      if (state === 'downloading') {
        return (
          <Text variant="bodySmall" style={styles.detail}>
            {t(strings.sttProgress, {
              done: formatBytes(bytes * asrStore.tinyAsrProgress, 0),
              total: formatBytes(bytes, 0),
            })}
          </Text>
        );
      }
      return null;
    };

    return (
      <View style={styles.row} testID={`${testIDPrefix}-stt`}>
        <View style={styles.rowHead}>
          <View style={styles.rowText}>
            <Text variant="titleSmall">{strings.sttRowTitle}</Text>
            <Text variant="bodySmall" style={styles.detail}>
              {t(strings.sttTinyRowModel, {size: formatBytes(bytes, 0)})}
            </Text>
          </View>
          {renderStatus()}
        </View>
        {state === 'downloading' && (
          <ProgressBar
            progress={asrStore.tinyAsrProgress}
            color={theme.colors.accent.greenStrong}
          />
        )}
        {lowDisk && (
          <Text
            variant="bodySmall"
            testID={`${testIDPrefix}-low-disk`}
            style={styles.error}>
            {t(l10n.voiceInput.insufficientStorage, {
              requiredMb: Math.ceil((bytes * ASR_DISK_HEADROOM_FACTOR) / MB),
              freeMb: Math.floor((asrStore.freeDiskBytes ?? 0) / MB),
            })}
          </Text>
        )}
        {state === 'error' && !lowDisk && (
          <Text variant="bodySmall" style={styles.error}>
            {strings.sttDownloadFailed}
          </Text>
        )}
      </View>
    );
  },
);
