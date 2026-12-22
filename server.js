const express = require('express');
const cors = require('cors');
const scraper = require('./scraper');
const sites = require('./sites');

const app = express();
app.use(cors());

const MANIFEST = {
  id: 'org.stremio.adultscraper',
  version: '4.0.0',
  catalogs: [],
  resources: ['stream'],
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  name: 'Adult Scraper Plus',
  description: 'Fetches all HTTP streams from MalluMV, DVDPlay, MovieNation, PikaHD, and KatMovieHD.',
  background: 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?q=80&w=2525&auto=format&fit=crop',
  logo: 'https://cdn-icons-png.flaticon.com/512/2504/2504903.png',
};

app.get('/', (req, res) => {
  res.json(MANIFEST);
});

app.get('/configure', (req, res) => {
  const html = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Adult Scraper Plus Configuration</title>
      <style>
        body {
          margin: 0;
          padding: 0;
          font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
          background: url('https://images.unsplash.com/photo-1536440136628-849c177e76a1?q=80&w=2525&auto=format&fit=crop') no-repeat center center fixed;
          background-size: cover;
          color: white;
          display: flex;
          justify-content: center;
          align-items: center;
          height: 100vh;
        }
        .container {
          background: rgba(0, 0, 0, 0.85);
          padding: 40px;
          border-radius: 15px;
          text-align: center;
          max-width: 500px;
          box-shadow: 0 10px 30px rgba(0,0,0,0.5);
        }
        h1 { margin-bottom: 20px; font-size: 2em; }
        p { margin-bottom: 30px; line-height: 1.6; }
        .btn {
          background: #e50914;
          color: white;
          padding: 15px 30px;
          text-decoration: none;
          border-radius: 5px;
          font-weight: bold;
          font-size: 1.1em;
          transition: background 0.3s;
        }
        .btn:hover { background: #b20710; }
        .sites {
          margin-top: 20px;
          font-size: 0.9em;
          opacity: 0.8;
        }
      </style>
    </head>
    <body>
      <div class="container">
        <h1>Adult Scraper Plus</h1>
        <p>Your gateway to high-quality HTTP streams from 5 major sources. Optimized for speed and minimal buffering.</p>
        <a href="stremio://manifest.json" class="btn">Install Addon</a>
        <div class="sites">
          Sources: MalluMV • DVDPlay • MovieNation • PikaHD • KatMovieHD
        </div>
      </div>
    </body>
    </html>
  `;
  res.send(html);
});

app.get('/stream/:type/:id.json', async (req, res) => {
  const { type, id } = req.params;
  const imdbId = id.replace('tt', '');
  
  // Fetch title from IMDB ID
  let title = '';
  try {
    const imdbRes = await fetch(`https://v2.sg.media-imdb.com/servlet/tt_${imdbId}.json`);
    if (imdbRes.ok) {
      const data = await imdbRes.json();
      title = data.title || '';
    }
  } catch (e) {
    console.error('IMDB fetch failed', e);
  }

  if (!title) {
    return res.json({ streams: [] });
  }

  try {
    // Search all sites
    const results = await scraper.searchAllSites(sites, title);
    
    // Find the best match pageUrl
    let bestMatch = null;
    for (const item of results) {
      if (item.title.toLowerCase().includes(title.toLowerCase())) {
        bestMatch = item;
        break;
      }
    }
    
    if (!bestMatch && results.length > 0) {
      bestMatch = results[0];
    }

    if (!bestMatch) {
      return res.json({ streams: [] });
    }

    // Extract streams from the best match page
    const siteConfig = sites.find(s => s.name === bestMatch.sourceSite) || sites[0];
    const streamData = await scraper.extractStreams(bestMatch.pageUrl, siteConfig);
    
    const streams = streamData.streams.map(s => {
      let url = s.url || s.externalUrl;
      return {
        name: `[${s.sourceSite}] ${s.quality || 'HD'} ${s.size || ''} ${s.mirrorLabel || ''}`,
        title: `${s.releaseTitle || title} | ${s.quality || 'Auto'} | ${s.size || 'N/A'}`,
        url: url,
        // No subtitles or extra metadata to prevent watermarks/text overlays
        behaviorHints: {
          bingeGroup: `adult-scraper-${s.host}`
        }
      };
    });

    res.json({ streams });
  } catch (error) {
    console.error(error);
    res.json({ streams: [] });
  }
});

const PORT = process.env.PORT || 7000;
app.listen(PORT, () => {
  console.log(`Addon listening on port ${PORT}`);
});