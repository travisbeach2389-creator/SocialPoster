# Socialposter

Write a post, pick a time, and send it to Instagram, Facebook and TikTok.

The app runs on your computer. Metricool does the publishing, so your computer can be off when a post goes out.

## Start it

1. Install [Node.js](https://nodejs.org) 20 or newer.
2. In this folder, run `npm install` and then `npm start`.
3. Open http://localhost:3000 and choose **Connect Metricool**.

Your Instagram, Facebook and TikTok accounts must be connected in Metricool first.

## Good to know

- **Plan:** any Metricool plan works. The Free plan allows 20 scheduled posts a month. The app uses Metricool's MCP server because its REST API needs the Advanced plan.
- **Images and videos:** paste links that open without signing in. Uploading a file from your computer is not supported yet.
- **What each network needs:** Instagram and TikTok posts need an image or video. A reel needs one video. Stories go to Instagram and Facebook only, without a caption.
- **Times** use the time zone set on your brand in Metricool.
- **Editing or cancelling** a scheduled post happens in Metricool.
- **Your sign-in** is saved in `data/metricool.json`, which git ignores. Treat that file like a password.

Set `PORT` to use a port other than 3000.

## Tests

`npm test` runs against a stand-in for Metricool, so it never touches your account.
