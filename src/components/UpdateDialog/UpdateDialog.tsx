import React, {useContext} from 'react';
import {Text} from 'react-native-paper';

import {observer} from 'mobx-react';

import {Dialog, DialogAction} from '../Dialog';
import {L10nContext} from '../../utils';
import {appUpdateStore} from '../../store';

/**
 * In-app update dialog for Android APK updates: offers the update with its
 * "What's New" changelog, shows download progress, offers retry on failure,
 * and after an update shows the installed version's changelog once. Driven
 * entirely by appUpdateStore; renders nothing unless attention is needed.
 */
export const UpdateDialog = observer(() => {
  const l10n = useContext(L10nContext);
  const {status, updateInfo, progress, lastError, pendingChangelog} =
    appUpdateStore;
  const alerts = l10n.appUpdate;

  const visible =
    pendingChangelog !== null ||
    status === 'available' ||
    status === 'downloading' ||
    status === 'error';

  let title = alerts.title;
  let description = '';
  const actions: DialogAction[] = [];

  if (pendingChangelog !== null) {
    // Post-update: show the changelog of the version just installed.
    title = alerts.whatsNewTitle;
    description = pendingChangelog;
    actions.push({
      label: alerts.closeButton,
      onPress: () => appUpdateStore.dismissWhatsNew(),
      mode: 'contained',
    });
  } else if (status === 'available') {
    description = alerts.description.replace(
      '{{version}}',
      updateInfo?.version ?? '',
    );
    actions.push({
      label: alerts.laterButton,
      onPress: () => appUpdateStore.dismiss(),
      mode: 'text',
    });
    actions.push({
      label: alerts.updateButton,
      onPress: () => appUpdateStore.startDownload(),
      mode: 'contained',
    });
  } else if (status === 'downloading') {
    description = alerts.downloading.replace('{{progress}}', String(progress));
    actions.push({
      label: alerts.cancelButton,
      onPress: () => appUpdateStore.cancelDownload(),
      mode: 'text',
    });
  } else if (status === 'error') {
    // updateInfo is kept after an error so Retry can restart the download.
    title = alerts.errorTitle;
    description = lastError ?? '';
    actions.push({
      label: alerts.closeButton,
      onPress: () => appUpdateStore.dismiss(),
      mode: 'text',
    });
    actions.push({
      label: alerts.retryButton,
      onPress: () => appUpdateStore.startDownload(),
      mode: 'contained',
    });
  }

  return (
    <Dialog
      testID="update-dialog"
      visible={visible}
      onDismiss={() =>
        pendingChangelog !== null
          ? appUpdateStore.dismissWhatsNew()
          : appUpdateStore.dismiss()
      }
      title={title}
      actions={actions}
      dismissable={false}>
      <Text variant="bodyMedium">{description}</Text>
      {status === 'available' && updateInfo?.changelog ? (
        <Text variant="bodySmall">{updateInfo.changelog}</Text>
      ) : null}
    </Dialog>
  );
});
