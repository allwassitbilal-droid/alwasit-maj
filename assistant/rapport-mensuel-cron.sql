-- 📊 Rapport mensuel automatique — Al Wasit
-- À exécuter UNE SEULE FOIS dans Supabase → SQL Editor.
-- Remplace WEBHOOK_SECRET_ICI par la valeur réelle du secret WEBHOOK_SECRET (le même que pour ?setup=).
-- Si le secret contient des caractères spéciaux (/ ? & espace…), encode-les en URL, ou choisis un secret simple (lettres+chiffres).

-- 1) Extensions nécessaires (sans effet si déjà activées)
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- 2) Planifie l'envoi : le 1er de chaque mois à 08:00 UTC (≈ 09:00 à Casablanca)
--    &envoi=1 => le rapport part en privé à CHAQUE membre inscrit au bot.
select cron.schedule(
  'rapport-mensuel',
  '0 8 1 * *',
  $$
  select net.http_get(
    url := 'https://izgvlzrqvpdgulpaamgc.supabase.co/functions/v1/assistant?rapport=WEBHOOK_SECRET_ICI&envoi=1'
  );
  $$
);

-- Pour voir les tâches planifiées :        select * from cron.job;
-- Pour supprimer cette tâche plus tard :    select cron.unschedule('rapport-mensuel');
-- Pour changer l'heure/jour : relance cron.schedule avec le même nom 'rapport-mensuel'.
