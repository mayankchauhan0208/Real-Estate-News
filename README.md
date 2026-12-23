# News API Pusher

Fetches real estate and business news every hour with GitHub Actions, removes duplicates, and sends only new articles to your Brokket API.

## How it works

- GitHub Actions admits one full run of `.github/workflows/news-pusher.yml` per hour. `normal-ingestion-watchdog.yml` recovers missed runs. `publishing-health.yml` opens a GitHub issue if ingestion or publishing stops.
- The script uses only the built-in strict source list. GitHub secrets cannot add broad/old source links.
- RSS feeds are parsed directly.
- Normal webpage/category pages are scraped for article links, then each article page is checked for description and thumbnail metadata.
- Each article gets a stable ID from its URL/title/source.
- Sent IDs are stored in `.state/sent-news.json`.
- GitHub Actions cache restores that state on the next run so repeated news is not sent again.
- New articles are sent to `APP_API_URL`.

## Local setup

```bash
npm install
copy .env.example .env
npm start
```

Edit `.env` with your real values before running locally.


## Admin control center

Run the local admin panel when you want to review sources, city toggles, dry-run results, rejected reasons, and posted-news history without starting a live news push:

```bash
npm run admin
```

Open `http://localhost:3000`. The local admin has no default login and only listens on your own computer. Set your login first:

```bash
npm run admin:set-password
```

This writes `.env` (never committed) for the local admin and `admin/login.json` (a salted hash) for the hosted page. Commit `admin/login.json` to enable the hosted login. The hosted login only hides the page; its data is public while this repository is public.

Set `ADMIN_AUTH=false` only for temporary local testing. See `ADMIN_GUIDE.md` for the safe operating checklist.

## Local 30-day other-city backfill

To fetch the last 30 days for all configured cities except Noida, Gurugram, and Faridabad, run:

```bash
npm run local:backfill-other-cities
```

This is dry-run only by default. It uses `ENABLED_CITY_CODES=all`, disables `noida,gurugram,faridabad`, and keeps `RESEND_BACKFILL=false` so saved dedupe is not bypassed.

After reviewing quality, run the same local backfill with API push enabled:

```bash
npm run local:backfill-other-cities -- --push
```
## GitHub setup

Create a new GitHub repo for this folder, then add these repository secrets:

- `APP_API_URL`: Optional override for the default PropertyMaster create endpoint, `https://api.propertymaster.com/api/news`.
- `APP_LIST_API_URL`: Optional override for the default PropertyMaster history endpoint, `https://api.propertymaster.com/api/news/list`.
- `APP_API_KEY`: API key or token, sent with every live run once this secret exists. Without it, requests are sent with no key.
- `APP_LIST_API_KEY`: Optional separate key for the history endpoint. Defaults to `APP_API_KEY`.

Optional repository variable:

- `MAX_ITEMS_PER_RUN`: Default is `80`.
- `MAX_ITEMS_PER_SOURCE`: Default is `300`.
- `MAX_PAGES_PER_SOURCE`: Default is `15` for supported paginated source pages.
- `DEFAULT_LOOKBACK_DAYS`: Default is `20` when no manual backfill date range is supplied.
- `DRY_RUN`: Set to `true` only for local audits. It prints publish candidates without calling the API or updating sent-news state.
- `ENABLE_NOIDA_CITY`: Set to `true` only for local Noida preparation. Noida API posting is blocked unless `ALLOW_NOIDA_API=true` is added later.
- `TARGET_CITY_CODES`: Optional comma-separated city filter, e.g. `noida` for a Noida-only dry run.
- `EXTRA_ARTICLE_URLS`: Optional exact article URLs, separated by comma, semicolon, or newline. Use only for manually found articles; each URL still has to pass the strict full-article filters.

The workflow receives an off-peak delivery opportunity every five minutes.
The durable heartbeat gate admits at most one normal production cycle per
60-minute start cadence, so the extra deliveries act as recovery opportunities rather than
duplicate ingestion runs:

```yaml
- cron: "3,8,13,18,23,28,33,38,43,48,53,58 * * * *"
```

Push-triggered runs are disabled. Manual runs are allowed. To rerun a date window without reposting already-sent articles, start the workflow manually and set:

- `backfill_from`: `2026-06-30`
- `backfill_to`: `2026-07-13`
- `max_items_per_source`: `300` or higher
- `max_pages_per_source`: `15`
- `max_items_per_run`: `80` or higher
- `resend_backfill`: keep unchecked
- `skip_titles`: optional exact titles to skip, separated by `||`
- `extra_article_urls`: optional exact URLs for clean manually found articles that the approved source list missed

If you deleted old API news and need to recreate the same date window, use the same backfill dates and set `resend_backfill` to checked. This bypasses the sent-news dedupe only for that dated manual run.

For a local Noida-only dry run, do not send to the API. Use:

```powershell
$env:ENABLE_NOIDA_CITY='true'
$env:DRY_RUN='true'
$env:TARGET_CITY_CODES='noida'
$env:BACKFILL_FROM='2026-06-23'
$env:BACKFILL_TO='2026-07-23'
npm.cmd start
```

For the June 25 cleanup run, use:

- `backfill_from`: `2026-06-25`
- `backfill_to`: `2026-07-13`
- `max_items_per_source`: `300`
- `max_pages_per_source`: `15`
- `max_items_per_run`: `120`
- `resend_backfill`: checked
- `skip_titles`: any already-restored titles separated by `||`
- `extra_article_urls`: optional exact URLs for clean manually found articles that the approved source list missed

The backfill still uses the same strict positive real-estate filters.

## Fetching rules

- Every active source is checked in each run. A source that fails three times in a row rests for 2, 6, 18, then 24 hours; one success brings it back. A source that loads but stays empty six times is checked every 6 hours.
- Article pages are remembered for 24 hours, so each run downloads only new ones.
- A site that refuses five article pages (HTTP 403 or 429) is left alone for the rest of the run.
- The same story from another publisher in the same city is skipped for 10 days (`filter 20`).
- Borderline stories are listed in `REVIEW_QUEUE.md`. Publish or remove one with the "Approve or Reject News" workflow. An approval overrides the editorial rules but never the already-published check.
- Optional AI check: add the `ANTHROPIC_API_KEY` secret and each article that passes every rule gets one last check for topic, city and tone (`filter 21`). If the service is down, the normal rules decide.

## API payload

The script sends one POST per article:

```json
{
  "title": "News title",
  "description": "Full news description from RSS",
  "cityCode": "gurugram",
  "isActive": true,
  "newsLink": "https://source.example/article",
  "thumbnailImage": "https://source.example/image.jpg",
  "postedBy": "Times of India",
  "createdAt": "2026-06-14T06:50:00.000Z",
  "postedByLogo": "https://source.example/logo.png"
}
```

If `APP_API_KEY` is provided, the script also sends:

```http
Authorization: Bearer YOUR_APP_API_KEY
```

Supported city codes are defined in `src/city-config.js` and switched on or off in `config/admin-settings.json`. The script reads the headline, description, article page text, and URL before deciding whether to post. It only sends positive real-estate, infrastructure, development, launch, investment, and project-promotion news for the target cities.

City handling:

- Gurugram, Gurgaon, Sohna, Pataudi/Patodi, Manesar/Manasar, Dwarka Expressway, Golf Course Road -> `gurugram`
- Faridabad, Greater Faridabad, Neharpar -> `faridabad`
- Exact Delhi NCR articles go to both `gurugram` and `faridabad`. Plain NCR without Delhi, or any outside-city/state evidence, is rejected.
- RERA, court, legal, complaint, fraud, crime, death, murder, suicide, protest, delay, stalled-project, buyer-distress, demolition, penalty, and other negative/defaming stories are skipped even if they mention real estate.
- Any outside-city evidence in the headline, description, full article text, or URL is treated as a hard reject.

If it cannot detect positive real-estate relevance and a target city, the article is skipped. There is no default city fallback.

## Default sources

Default sources are always used. Broad old source injection is disabled, so `NEWS_SOURCES` is ignored even if it still exists as a GitHub secret.

- `https://www.hindustantimes.com/real-estate`
- `https://www.hindustantimes.com/topic/faridabad/news`
- `https://economictimes.indiatimes.com/industry/services/property-/-cstruction`
- `https://economictimes.indiatimes.com/news/company/corporate-trends`
- `https://www.cnbctv18.com/real-estate/`
- `https://timesofindia.indiatimes.com/real-estate/news`
- `https://realty.economictimes.indiatimes.com/tag/gurugram`
- `https://realty.economictimes.indiatimes.com/tag/faridabad`
- `https://realty.economictimes.indiatimes.com/news/residential`
- `https://realty.economictimes.indiatimes.com/news/commercial`
- `https://realty.economictimes.indiatimes.com/news/infrastructure`
- `https://realty.economictimes.indiatimes.com/news/industry`
- `https://www.moneycontrol.com/news/business/real-estate/`
- `https://www.constructionworld.in/latest-construction-news/real-estate-news`
- `https://www.outlookmoney.com/topic/real-estate`
- `https://www.tribuneindia.com/topic/real-estate`
- `https://torbitrealty.com/category/news/city-updates/gurugram/`
- `https://indianinfrastructure.com/`
- `https://urbantransportnews.com/`
- `https://www.metrorailnews.in/`
- `https://themetrorailguy.com/`
- `https://news.railanalysis.com/`
- `https://www.delhimetrorail.com/`
- `https://ncrtc.in/`
- `https://realtynmore.com/latest-news/`
- `https://realtynxt.com/`
- `https://www.track2realty.track2media.com/`
- `https://propnewstime.com/`
- `https://hsvphry.org.in/`
- `https://www.bptp.com/media`
- `https://www.dlf.in/media`
- `https://m3mindia.com/media`
- `https://smartworlddevelopers.com/media`
- `https://www.signatureglobal.in/`
- `https://www.centralpark.in/media.php`
- `https://www.godrejproperties.com/media/press`
- `https://www.emaarindia.com/media/`
- `https://www.whitelandcorporation.com/`
- `https://maxestates.in/news_and_media`
- `https://www.birlaestates.com/media-centre.aspx`
- `https://www.puriconstructions.com/`
- `https://www.omaxe.com/`
- `https://www.rpsgroupindia.com/`

Noida sources are opt-in only when `ENABLE_NOIDA_CITY=true`:

- `https://realty.economictimes.indiatimes.com/tag/noida`
- `https://realty.economictimes.indiatimes.com/tag/greater%2Bnoida`
- `https://realty.economictimes.indiatimes.com/amp/tag/greater%2Bnoida`
- `https://realty.economictimes.indiatimes.com/tag/jewar`
- `https://realty.economictimes.indiatimes.com/tag/yamuna%2Bexpressway`
- `https://realty.economictimes.indiatimes.com/tag/noida%2Bairport`
- `https://realty.economictimes.indiatimes.com/tag/noida%2Bauthority`
- `https://realty.economictimes.indiatimes.com/tag/greater%2Bnoida%2Bauthority`
- `https://realty.economictimes.indiatimes.com/tag/yeida`
- `https://realty.economictimes.indiatimes.com/rss/residential`
- `https://realty.economictimes.indiatimes.com/rss/commercial`
- `https://realty.economictimes.indiatimes.com/rss/infrastructure`
- `https://realty.economictimes.indiatimes.com/rss/industry`
- `https://realty.economictimes.indiatimes.com/rss/regulatory`
- `https://www.hindustantimes.com/cities/noida-news`
- `https://www.hindustantimes.com/topic/noida/news`
- `https://www.hindustantimes.com/topic/greater-noida/news`
- `https://www.hindustantimes.com/topic/noida-authority/news`
- `https://www.hindustantimes.com/topic/greater-noida-authority/news`
- `https://www.hindustantimes.com/topic/yamuna-expressway/news`
- `https://www.hindustantimes.com/topic/jewar-airport/news`
- `https://www.hindustantimes.com/topic/yeida/news`
- `https://economictimes.indiatimes.com/industry/services/property-/-cstruction`
- `https://www.moneycontrol.com/news/business/real-estate/`
- `https://www.cnbctv18.com/real-estate/`
- `https://timesofindia.indiatimes.com/real-estate/news`
- `https://www.constructionworld.in/latest-construction-news/real-estate-news`
- `https://realtynmore.com/latest-news/`
- `https://realtynxt.com/`
- `https://propnewstime.com/`
- `https://www.track2realty.track2media.com/`
- `https://www.niairport.in/en/company/news/overview/news-overview`
- `https://www.yamunaexpresswayauthority.com/web/`
- `https://www.yamunaexpresswayauthority.com/web/announcement/`
- `https://gnida.up.gov.in/en/news`
- `https://gnida.up.gov.in/en/announcements`
- `https://www.atsgreens.com/blog`
- `https://www.mahagunindia.com/media`
- `https://countygroup.in/`
- `https://www.prateekgroup.com/blog`
- `https://www.gulshangroup.com/`
- `https://www.aba-corp.com/`
- `https://indianexpress.com/about/noida-authority/`
- `https://indianexpress.com/about/greater-noida-authority/`
- `https://timesofindia.indiatimes.com/city/noida`


