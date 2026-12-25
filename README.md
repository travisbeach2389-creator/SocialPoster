# Socialposter

Write a post, pick a time, and send it to Instagram, Facebook and TikTok.

The app runs on your computer and can publish in two ways:

| | Through Metricool | Direct, without Metricool |
|---|---|---|
| Setup | Sign in | Your own Meta and TikTok developer apps |
| When a post is due | Your computer can be off | This app must be running |
| Instagram | Posts for you | Posts for you |
| Facebook | Posts for you | Hidden from the public until your Meta app is Live |
| TikTok | Posts for you | Videos only, sent to your TikTok inbox for you to post |
| Limits | 20 scheduled posts a month on the Free plan | Each network's own limits |

You can connect both, and choose one for each post under **Post from**.

## Start it

1. Install [Node.js](https://nodejs.org) 20.12 or newer.
2. In this folder, run `npm install` and then `npm start`.
3. Open http://localhost:3000 and choose **Connect** next to Metricool. Your accounts must be connected in Metricool first.

## Post without Metricool

Copy `.env.example` to `.env`, fill in the keys from the steps below, and restart the app.

### Instagram and Facebook

You need a Facebook Page, and an Instagram business or creator account linked to it.

1. Create an app at [Meta for Developers](https://developers.facebook.com/apps) and add Facebook Login to it.
2. If the Facebook Login settings ask for a redirect address, use `http://localhost:3000/oauth/meta`.
3. Copy the app ID and app secret into `.env`, restart, and choose **Connect**. Tick your Page and Instagram account when Facebook asks.

Meta says [no app review is needed](https://developers.facebook.com/docs/instagram-platform/app-review) for a business you own. While the app is in [Development mode](https://developers.facebook.com/docs/development/build-and-test/app-modes), only people with a role on it can see what it posts to Facebook.

### TikTok

1. Create an app at [TikTok for Developers](https://developers.tiktok.com/apps) with Login Kit for desktop and the Content Posting API.
2. Ask for the `user.info.basic` and `video.upload` scopes, and add `http://localhost:3000/oauth/tiktok` as a redirect address.
3. Copy the client key and client secret into `.env`, restart, and choose **Connect**.

At the scheduled time the video goes to your TikTok inbox, where you add the caption and post it. The app does not post publicly on its own, because TikTok keeps such posts private until it audits the app, and [its rules](https://developers.tiktok.com/docs/en/content-sharing-guidelines) turn down tools for your own accounts.

## Good to know

- **Images and videos:** paste links that open without signing in. Direct posting needs links to the file itself, ending in something like `.jpg` or `.mp4`, and Instagram then only accepts JPEG images.
- **What each network needs:** Instagram and TikTok posts need an image or video. A reel needs one video. Stories go to Instagram and Facebook only, without a caption.
- **Missed posts:** if the app was off when a direct post was due, it still goes out up to an hour late. After that it is marked as missed.
- **Failed posts** are never retried automatically, so nothing goes out twice.
- **Times** use your brand's time zone in Metricool. Direct posts use this computer's, unless you set `TIMEZONE`.
- **Cancelling:** cancel direct posts in the app, and the others in Metricool.
- **Your sign-ins and queue** are saved in the `data` folder, which git ignores. Treat it and `.env` like passwords.

Set `PORT` to use a port other than 3000. The redirect addresses above change with it.

## Tests

`npm test` runs against stand-ins for Metricool, Meta and TikTok, so it never touches your accounts.
