import { inject } from '@nulweld/web';
import { I18N_TOKEN } from '@nulweld/i18n';
import { LinkButton } from '../components/link-button.tsx';

export function NotFoundPage() {
  const { t } = inject(I18N_TOKEN);
  return (
    <div class="nw-container nw-not-found">
      <span class="nw-not-found-code">404</span>
      <h1 class="nw-page-title">{t('SITE.NOT_FOUND_TITLE')}</h1>
      <p class="nw-page-subtitle">{t('SITE.NOT_FOUND_DESC')}</p>
      <LinkButton to="/" status="primary">
        {t('SITE.BACK_HOME')}
      </LinkButton>
    </div>
  );
}

export default NotFoundPage;
