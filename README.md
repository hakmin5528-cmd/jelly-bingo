# Jelly Bingo

Node.js + Socket.IO 기반 온라인 5×5 빙고 게임.

- 호스트가 방을 만들고, 다른 플레이어는 방 코드(또는 초대 링크)로 참여 (최대 8명)
- 3줄 빙고를 완성하면 순위 확정, 마지막 1명이 남을 때까지 진행
- **숫자 모드**: 1~25 숫자 보드
- **주제 모드**: 방장이 주제(예: 영화)를 정하면 각자 단어 25개 작성. 띄어쓰기·대소문자는 무시하고 같은 답으로 인정
- 한 차례 30초, 시간 초과 시 자동 호출

## 웹에 배포 (Render)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/hakmin5528-cmd/jelly-bingo)

버튼을 누르고 GitHub로 로그인 → **Apply** 하면 `render.yaml` 설정대로 배포됩니다.
이후 `main` 브랜치에 푸시할 때마다 자동으로 재배포됩니다.

> 무료 플랜은 15분간 접속이 없으면 잠들고, 다음 접속 시 깨어나는 데 30초~1분 정도 걸립니다.

## 로컬 실행

```bash
npm install
npm start
```

브라우저에서 http://localhost:3000 접속. 포트는 `PORT` 환경변수로 변경 가능.
