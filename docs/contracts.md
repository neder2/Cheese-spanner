# 치즈 스패너 치지직 연동 계약

## 접근 범위

외부 서버에 제공하는 공개 API나 다른 확장이 호출하는 API는 없어요. 치지직 페이지, 네이버 API, Chrome 확장 메시지 사이에서 사용하는 입출력을 구분해요. 아래 API·DOM 형식은 저장소가 현재 처리하는 계약이며 네이버의 장기 호환 보장이 아니에요. 기존 계약은 2026-09-28 코드 확인과 fixture 기준이고, 이날 실제 서비스 응답을 다시 측정한 결과는 아니에요. 카테고리 제외는 2026-10-01 최종 코드 확인과 2026-09-30 인증정보 없는 HTTP 확인 기준이며 실제 Chrome 동작은 미검증이에요.

일반 JSON 조회는 기존 로그인 세션을 포함한 요청을 사용해요. 공용 `fetchJson`의 기본 타임아웃은 12초지만 소비자가 다른 값을 줄 수 있어요. HTTP 실패는 `HTTP <상태>` 오류, JSON 해석 실패는 파싱 오류로 전달돼요. 내부 타임아웃과 외부 취소가 모두 AbortError일 수 있으므로 취소 이유는 호출자의 signal과 함께 판단해요. 응답의 `code/content` 검증은 API 소비자별로 달라요. HTTP 성공만으로 모든 API의 내용까지 정상이라고 단정하지 않아요.

## 옛 이름으로 남긴 영속 식별자

2026-10-21에 전역 이름·확장 메시지·DOM 마커·로그를 `CheeseSpanner`·`cheese-spanner` 계열로 바꿨어요. 실행 코드에서는 `shared/legacyIdentifiers.js`가 호환 식별자를 제공해요. 아래 식별자는 업데이트 뒤에도 사용자 브라우저에 남는 값을 가리키므로 의도적으로 옛 이름을 유지해요. 이전 경로 없이 이름만 바꾸면 기존 기록·설정을 읽지 못하거나, 옛 이름의 알람·등록이 남아 중복으로 동작해요.

- 확장 sync: `betterchzzkPinnedFollowingChannelIds`, `betterchzzk:following-folders:v1`
- 확장 local: `betterChzzkOptionsGroupOpen:{id}`, `betterChzzkLiveWatchHistory`, `cheese-spanner:watch-history:recent:v1`, `betterchzzkFollowingLiveTitleHistory`, `cheese-spanner:following-titles:v1:<0~99>`, `betterchzzkCategoryExclusionsV1`, `betterchzzkCommentDeviceId`, `betterChzzkAmbientPlayerOff`, `betterchzzk:chat-multiview:v1`, `betterchzzk:panel-resize:sidebar-width:v1`·`chat-width:v1`·`chat-height:v1`, `betterchzzk:live-start-channels`·`-state`·`-status`·`-fast-wait`, `betterchzzk:following-list-state`, `betterchzzk:update-guide-state`, `betterchzzk:audio-compressor-tabs`·`-preference`·`-cleanup-pending`, `betterChzzkMultiviewDelay:{id}`, `betterChzzkMultiviewQuality:{id}`
- 확장 session: `betterchzzk:audio-compressor-cleanup-pending`
- 치지직 사이트 sessionStorage: `betterChzzkMultiviewSession`, `betterChzzkListFilterSession`
- 옵션 페이지 localStorage: `betterChzzkOptionsLastTabId`, `betterChzzkOptionsLastTab`(옛 탭 순번)
- `chrome.alarms` 이름: `betterchzzk:live-start`, `betterchzzk:live-start-fast`, `betterchzzk:following-title-history`
- 방송 알림 ID 접두사: `betterchzzk:live-start:`
- `persistAcrossSessions` 동적 광고 콘텐츠 스크립트 ID: `betterchzzk-ad-video`
- 정리하거나 접근하지 않음을 확인하는 데만 쓰는 옛 키: `betterchzzkUpdateNotice`, `betterchzzkUpdateReadVersion`, `betterchzzk:quality-update-notice`, `betterChzzkChatToolsModeratorCache`, `betterchzzk:panel-resize:v1`, `betterchzzk:vod-chat-resume`, `betterchzzk:vod-chat-reload:`, `betterchzzk:audio-compressor-active`, `betterchzzk:auto-quality:state-cache`

설정 파일 백업·복원도 이 키를 직접 읽고 쓰므로 키를 바꿀 때는 이전 경로와 함께 백업 경로도 고쳐야 해요. 새로 만드는 영속 키는 `cheese-spanner:` 접두사를 써요.

## 외부 데이터 입력

| 입력·호출                                                                                                                      | 사용하는 응답                                                                                                               | 실패·변형의 처리                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET `api.chzzk.naver.com/service/v2/channels/{id}/live-detail`, v3 동형 경로                                                   | `channel`, `liveId`, `status`, `liveTitle`, `openDate`, `livePlaybackJson` 등 소비 기능에 필요한 필드                       | 채널·현재 요청 정체성 불일치는 현재 화면에 반영하지 않아요. 알림은 code 200·일치 채널·OPEN/CLOSE·유효한 liveId를 요구해요                                                                                                                                                                                                                                                                                                                                                                             |
| GET `/service/v1/channels/{id}`                                                                                                | 채널 ID·이름·프로필, 팔로워 조회에 필요한 채널 정보                                                                         | 잘못된 ID·빈 이름·조회 실패를 성공 등록으로 만들지 않아요                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| GET `/service/v1/search/channels`와 검색 파라미터                                                                              | 입력 검색어에 해당하는 채널 결과                                                                                            | 이전 입력·닫힌 패널·이전 경로의 늦은 결과는 폐기해요                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| GET `/service/v1/channels/{id}/videos`와 page·size                                                                             | 영상 목록·페이지 종료 정보, videoNo·제목·길이·날짜                                                                          | 상한·기간 경계·마지막 페이지를 구분하고 불완전 조회를 완성된 인덱스로 캐시하지 않아요. 채널 영상 검색의 진행률은 목록의 숫자 `watchTimeline`을 상세 API처럼 초 위치라고 가정해 계산해요. 로그인 응답의 타입·단위는 미실측이에요(2026-10-30 비로그인 목록 표본 5건은 모두 null)                                                                                                                                                                                                                        |
| GET `/service/v2/videos/{videoNo}`                                                                                             | 방송 시작·종료·길이와 연결된 이전 VOD 정보                                                                                  | 연결 순환·조회 상한을 제한해요. 보조 상세 실패와 외부 취소를 나눠요                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| GET `/service/v1/lives`, `/service/v2/categories/{type}/{id}/lives` 또는 `/videos`, `/service/v1/categories/{type}/{id}/clips` | `liveId`, `concurrentUserCount`, `publishDateAt`, `readCount`, `clipUID` 등 경로별 다음 커서와 목록                         | 커서의 0과 누락을 구분해요. 잘못된 경로 인코딩·조회 실패·동일 경로의 새 세대 요청을 처리해요                                                                                                                                                                                                                                                                                                                                                                                                          |
| GET `/service/v1/channels/following-lives?sortType=RECOMMEND`                                                                  | code 200, `content.followingList[].channel.channelId`·`channelName`, `liveInfo.liveId`·`liveTitle`(팔로잉 라이브 제목 이력) | 401·403은 로그인 필요로 보고 그 조회 경로를 10분 쉬어요. 형식이 다르거나 실패하면 저장값을 바꾸지 않고 라이브 ID·제목 없는 항목은 건너뛰어요                                                                                                                                                                                                                                                                                                                                                          |
| GET `/service/v1/channels/followings/live`, `/followings?page=0&size=…&sortType=FOLLOW`, 배지 assets 조회                      | 팔로잉 순서·라이브 여부·현재 채널·배지                                                                                      | 현재 목록에 대응하지 않는 저장 ID만으로 가짜 보충 채널을 만들지 않아요                                                                                                                                                                                                                                                                                                                                                                                                                                |
| GET `/service/v1/live/{liveId}/auto-play-info`                                                                                 | 실제 미리보기 재생 정보                                                                                                     | 미리보기용 정보가 재생 불가해도 유효한 live-detail 소스를 무조건 버리지 않아요                                                                                                                                                                                                                                                                                                                                                                                                                        |
| GET `apis.naver.com/nng_main/nng_comment_api/v1/type/{objectType}/id/{objectId}/comments`                                      | 댓글·BEST·답글·`page.next` 및 현재 확인된 페이지 정보                                                                       | 잘못된 페이지 형식은 빈 결과가 아닌 오류예요. `page.next`가 없는 관측 형식에서는 offset과 실제 행 수로 이어가요. `comments` 키가 아예 없고 `commentActive`가 boolean인 code 200 응답은 빈 목록(false면 비활성)으로 읽어요. 키가 있는데 형식이 다르면 계속 오류예요. 2026-10-30 비로그인 GET에서 업로드 영상 9632707의 `STREAMING_VIDEO` 요청이 `{commentActive:true}`만 돌려줬고, 공개 웹 번들의 원본 VOD 화면도 같은 objectType으로 요청해 `comments?.data`가 없으면 빈 목록으로 읽었어요(정적 확인) |
| GET `comm-api.game.naver.com/nng_main/v1/user/getUserStatus`                                                                   | code 200, `content.loggedIn`, `content.userIdHash`                                                                          | 미로그인·무효 ID·조회 실패면 본인 활동 수집·후원 가져오기를 확정하지 않고 다시보기 내 채팅을 강조하지 않아요. 열린 치지직 탭의 CORS·로그인 환경을 사용하며 별도 host 권한이 선언된 것으로 착각하지 않아요                                                                                                                                                                                                                                                                                             |
| GET `api.chzzk.naver.com/commercial/v1/product/purchase/history?page=…&size=…&searchYear=…&searchMonth=…`                      | `donationType: CHAT`, `purchaseDate`, `channelId`, `channelName`, `payAmount`, `donationText`와 페이지 정보                 | 본문이 없는 일반 후원은 빈 본문으로 유지해요. 날짜·수량·페이지 변화·계정 불일치·한도 초과면 완료 스냅샷을 저장하지 않아요                                                                                                                                                                                                                                                                                                                                                                             |
| GET `/service/v1/channels/{id}/log-power`, PUT `/claims/{claimId}`                                                             | 서버가 제공한 `content.claims`, claimType·claimId와 수령 응답                                                               | WATCH_1_HOUR는 이 API 수령 경로에서 제외해요. 다른 채널·비활성화 후 응답은 수령으로 이어지지 않아요                                                                                                                                                                                                                                                                                                                                                                                                   |

첫 두 행 이후 origin이 생략된 `/service/…` 경로는 `https://api.chzzk.naver.com`이에요. 댓글 요청은 objectId, objectType, limit, offset, orderType, 선택적 originalLoungeId를 사용하고 PC/web 헤더와 확장 local에 보관한 무작위 deviceId를 전달해요. 로그인 자격 증명과 deviceId는 같은 것이 아니에요.

댓글 탭과 채널 영상 검색은 `page.next`를 다음 요청의 `offset`으로 사용해요. 현재보다 작은 값도 유효해요. 0·`null`·빈 행은 끝이고, 다음 위치가 생략된 경우에만 한 쪽이 가득 차면 실제 행 수만큼 더해요. 음이 아닌 안전한 정수와 그 숫자 문자열만 받아요. 소수·현재 위치·같은 영상과 정렬에서 이미 방문한 위치는 자동으로 재요청하지 않아요. 받은 댓글을 유지하고 댓글 탭에서는 실패한 쪽을 직접 다시 시도할 수 있게 해요. 검색은 해당 영상의 댓글 조회 실패를 표시해요.

### 카테고리 이름 검색과 라이브 식별

이름 검색은 GET `https://api.chzzk.naver.com/manage/v1/auto-complete/categories?keyword=<검색어>&size=50`을 사용해요. 앞뒤 공백을 뺀 검색어를 URL 인코딩하며 입력은 최대 100 UTF-16 code unit이에요. 빈 입력은 요청하지 않아요. 정상 응답은 `code:200`, 배열 `content.results`이고 각 항목의 `categoryType`, `categoryId`, `categoryValue`를 사용해요. 최대 50개의 유효한 후보를 받고 같은 유형·ID 쌍은 중복 제거해요. 같은 이름의 서로 다른 유형·ID는 별개 결과예요.

검색 후보의 GET `/service/v1/categories/{type}/{id}/info`에서 정확히 일치하는 유형·ID와 음수가 아닌 안전 정수 `concurrentUserCount`를 확인해 카테고리 전체 동시 시청자 수 내림차순으로 정렬해요. 확인된 0명 후보만 제외하며 저장된 제외 목록은 변경하지 않아요. 미조회·실패·정체성 불일치는 수치 미확인으로 끝에 표시하고 동률은 검색 API 순서를 유지해요. 상세 조회는 최대 4개 동시 실행·각 3초·전체 5초 범위이고, 정상 수치는 최대 200개·5분 메모리 캐시에 보관해요. 미확인 수치가 있는 검색은 완료 캐시로 남기지 않아요. 이름 검색과 상세 조회에 같은 취소 신호를 연결해요. 2026-10-03 실제 Chrome 상세 응답에서 `GAME/MapleStory`의 `openLiveCount:49`, `concurrentUserCount:1218`을 확인했어요. 순간 집계이며 고정 수치가 아니에요.

HTTP·JSON 실패, code 불일치, results 누락·잘못된 형식은 검색 오류예요. 비어 있는 results는 정상 빈 결과이고, 비어 있지 않은 results에 유효한 항목이 하나도 없으면 오류로 처리해요. 입력 변경·추가 패널 닫기·페이지 이동·OFF 뒤 응답은 현재 검색에 반영하지 않아요. 내부 타임아웃은 검색 실패로 표시하고 결과 없음으로 바꾸지 않아요. 요청에는 검색어·size만 넣고 선택한 제외 목록 전체는 보내지 않아요.

카테고리 클립은 현재 선택된 기간과 정렬을 `filterType`·`orderType`으로 조회해요. 드롭스 목록은 `drops-lives`에서 같은 정렬과 선택된 캠페인을 조회해요. 화면에서 선택을 확인할 수 없는 클립·드롭스 목록은 현재 표시된 카드에서만 검색해요.

제외 패널의 태그 검색은 현재 원본 카드와 `/service/v1/lives`의 모든 시청자 구간을 사용해요. 일반 태그는 `tags`, 같이보기 종류·대회명은 `watchPartyNo`·`watchPartyType`·`watchPartyTag`, 드롭스와 프라임은 `dropsCampaignNo`·유료 상품 ID로 판정해요. 기존 목록 조회와 페이지를 공유하고 가장 오래된 페이지의 수신 시각부터 5분간 태그 이름과 커서를 재사용해요. 한 번에 최대 200페이지를 읽고 남은 페이지는 ‘태그 계속 찾기’로 이어가요. 입력 변경·패널 닫기는 태그 검색의 요청 참여만 취소해요. 이름 일부가 일치하는 태그는 ‘태그 더 보기’로 50개씩 끝까지 볼 수 있어요. 카테고리는 최대 50개까지 표시하고, 한쪽 조회가 실패해도 확보한 후보는 선택할 수 있어요.

전체 라이브 목록의 카테고리 정체성은 `/service/v1/lives` 항목의 `categoryType`·`liveCategory`이며 표시 이름은 `liveCategoryValue`예요. 원본 카드의 카테고리 링크는 같은 출처의 `/category/{type}/{id}/lives` 또는 끝 슬래시가 있는 형태를 해석하고 경로 조각을 디코딩해요. 현재 원본 링크가 없거나 여러 링크의 정체성이 충돌하면 이름·태그·제목이나 오래된 API 값으로 대신 판정하지 않아요. 메타데이터 후보와 확장이 추가한 카드는 비어 있지 않은 id·channelId 일치와 양의 안전 정수 liveId를 요구하고 현재 결합을 다시 확인해요. liveId 결측·0·음수·소수·안전 범위 초과는 카테고리 제외에서 통과시키며 원본의 현재 링크 판정과 독립이에요. 추가 카드 템플릿의 옛 카테고리 링크는 현재 유형·ID로 바꿔요.

2026-09-30 인증정보 없는 HTTP 요청에서 검색어 `마리모`는 `GAME`·`Marimo_League`·`마리모 리그`를 반환했고, GET `/service/v1/categories/GAME/Marimo_League/info`의 `openLiveCount`는 0이었어요. 공식 공개 코드도 링크에 categoryType·liveCategory를 그대로 사용했어요. 이 근거는 방송이 없는 검색 결과와 대문자 유형의 입력 계약을 뒷받침하며 실제 Chrome의 요청·원본 카드 DOM 성공을 증명하지 않아요.

이미지·미디어의 URL은 HTTPS와 용도별 허용 호스트로 검증해요. 현재 공용 허용 목록에는 pstatic 하위 호스트, 이미지용 `livecloud-thumb.akamaized.net`, 미디어용 `ex-nlive-streaming.navercdn.com`이 있어요. URL 검증 통과가 선택 권한·CORS·브라우저 재생 성공까지 보장하지는 않아요.

멀티뷰는 OPEN 상세의 `livePlaybackJson.media`에서 확인된 LLHLS, 다음으로 HLS 소스를 선택해요. 재생 JSON 오류·지원 소스 없음·종료 방송은 실패 상태예요. 미리보기는 live-detail·auto-play-info의 실제 소스를 검증하며 네이티브 목록 미리보기와 확장 소유 미리보기의 제어 경로를 구분해요. 확장 미리보기는 hls.js와 브라우저 기본 HLS 양쪽에서 LLHLS 재생이 실패하면 같은 응답의 일반 HLS URL을 한 번 시도해요. 재시도는 음량·음소거와 hls.js의 화질 상한을 유지해요. 미리보기를 닫거나 소스를 교체하면 이전 소스의 이벤트 처리를 끝내요. 원격 JS·WASM을 재생 응답으로 받아 실행하지 않아요.

## DOM·페이지 객체 입력

| 대상                | 입력 정체성·조건                                                                                                                                                                                                                                                                                                                                                                                            | 출력·실패                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 재생 컨트롤         | 현재 메인 video와 같은 플레이어에 속한 pzp 컨트롤                                                                                                                                                                                                                                                                                                                                                           | 확인된 버튼·트랙만 제어해요. 없거나 교체된 객체를 과거 참조로 제어하지 않아요                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 자동 넓은 화면      | 최상위 일반 live(`/live/{channelId}`)의 `.chzzk_player.type_live`·VOD(`/video/{videoNo}`)의 `.chzzk_player.type_vod` 안 메인 `.pzp-pc`와 표시 가능한 `.pzp-pc__viewmode-button`(2026-12-26 공개 번들 `index-BlQmBD2g.js`·`player-vendor-D4lgOGaK.css` 기준, `.chzzk_player.is_large`와 버튼 `checked`·`aria-label="좁은 화면"`, `--beforeplay`·`--ended`·`--fullscreen`·좁은 플레이어에서는 `display:none`) | 경로 종류별 설정(`liveAutoWideScreenEnabled`·`vodAutoWideScreenEnabled`)이 켜졌을 때 입장당 최대 1회 전환(미반영 시 최대 3회 확인 후 중단)해요. 이미 `.is_large`이거나 간편 플레이어(`/simple`)·미니 플레이어(`.pip_mode`·`.miniplayer`·`.scroll_pip`)·PiP·전체화면·라이브 광고 구간·이전 채널에서 아직 교체되지 않은 플레이어에서는 클릭하지 않고, 전환 완료 후 DOM 감시를 해제해요                                                                                                                                                                                                                                               |
| 재생 오류 안내      | 메인 `.pzp-pc.pzp-pc--error` 내부의 표시된 `.pzp-pc__error-dialog`/`.pzp-pc-ui-error-dialog`와 `.pzp-pc-ui-error-dialog__message`(2026-12-09 공개 번들 `player-vendor-CZwc7ZVg.js`·`player-vendor-D9X_7Iln.css` 기준, `.pzp-pc:not(.pzp-pc--error)`에서는 `display:none`)                                                                                                                                   | 확인된 일시적 오류 문구(`error.0`~`3`, `error.refresh`, `vodError.recoverable`/`unknown`)일 때만 2초 뒤 `location.reload()`를 실행해요. 광고·미리보기·멀티뷰·모달·사이드바, 영구 오류, `chzzk6.naver` 링크(다른 창 재생 충돌), 녹화 중·숨김·오프라인에서는 실행하지 않으며, 사이트 `sessionStorage` 키 `cheese-spanner:playback-error-reload:v1`로 주소당 2분 내 최대 3회로 제한해요                                                                                                                                                                                                                                               |
| 라이브·VOD 채팅     | live의 `aside#aside-chatting`, VOD의 `aside#vod-aside`와 log·message 구조                                                                                                                                                                                                                                                                                                                                   | 현재 작성자·역할·본문·작성 시각을 읽어요. 메시지 정체성 없는 행 재사용을 새 데이터로 확정하지 않아요                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 주간 랭킹           | `aside#aside-chatting` 직속 랭킹 상자. 2026-10-12 공개 번들 기준 접힘·축소 `_ranking_button_`, 이번 주 랭킹 없음 `_no_ranking_header_`(접힘)·`_contents_` 안 `_no_ranking_button_`(펼침), 통나무 파워 펼침 `_show_power_`, 후원 펼침 `_refresh_button_`와 `_icon_ranking_`                                                                                                                                  | 랭킹 상자만 숨기고 채팅 목록·헤더·보상 알림은 숨기지 않아요. 축소 상태에서 랭킹이 없을 때 남는 빈 상자(아래 구분선)는 그대로예요                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| React 메시지        | 해당 행의 `__reactProps$*` 아래 관측된 `children.props.chatMessage`                                                                                                                                                                                                                                                                                                                                         | timestamp는 검증한 epoch, 본인 활동은 일치 작성자·NORMAL·지원 종류, VOD 내 채팅 강조는 형식을 검증한 `user`(작성 계정 해시)만 전달해요. 블라인드 원문 표시는 가장 가까운 메시지의 key·user·time·profile을 검증하고 `BLIND`·`CBOTBLIND`·`HIDDEN`·`RECLAIM`·`FILTERED`에서 현재 또는 같은 식별값으로 미리 확인한 문자열 `originalContent`를 전달해요. NORMAL은 원문 없이 식별값만 전달해요(2026-11-08 Chrome: profile은 객체이고 userIdHash는 user와 같았어요). 객체·콜백 전체를 넘기지 않아요. 2026-10-21 `/video/7284936`에서 VOD 행의 `user`가 같은 메시지의 `profile.userIdHash`와 16/16개 같았고, 닉네임은 작성 당시 값이었어요 |
| 확인형 안내         | live·video의 유일한 `ad_blocking_info_layer` 안내, 제한된 문구 변형·중립 래퍼·고정 도움말, 활성 `확인` 버튼과 같은 단일 `__reactProps$*`                                                                                                                                                                                                                                                                    | 표시와 무관하게 검증한 단일 신뢰 조건·false 호출의 onClick만 1회 실행, 실제 제거까지 최대 1초 숨겨요. 거절·예외·초과·반복은 안내를 남겨요                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 사이드바 이동       | 현재 사이드바의 링크와 React Router navigator                                                                                                                                                                                                                                                                                                                                                               | 처리 가능한 이동만 위임하고 원래 React 노드를 임의로 옮기지 않아요                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 팔로잉 목록 더보기  | `nav[aria-label="팔로우"]`의 목록 아래 `더보기`·`접기` 버튼(aria-expanded). 2026-10-13 공개 번들 `index-VdvK-ysl.js` 기준 목록은 최대 505개를 받아 접힌 5개로 시작하고, `더보기`마다 50개씩 늘며 모두 보일 때만 `접기`(true)가 돼요. `접기`는 5개로 돌아가요. 목록 새로고침은 첫 `더보기` 때의 개수(55개)로 다시 잘라요. 행 key는 순번이에요                                                                | 폴더가 펼친 폴더의 빠진 채널을 위해서만 대신 눌러요. 행 수가 바뀐 것을 확인한 뒤에만 다시 누르고, 끝까지 펼쳐도 없던 채널은 다시 누를 이유로 삼지 않아요. 사용자가 직접 `접기`를 누르면 다음 폴더 펼침까지 두어요                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 패널 너비           | 펼친 `#sidebar`와 같은 부모의 `#layout-body`, 일반 live/video에서 영상 형제와 가로로 나란한 `#aside-chatting`·`#vod-aside`·`#cheese-spanner-vod-comment-aside`                                                                                                                                                                                                                                              | 현재 대응 여백·표시 영역이 확인될 때만 가로 너비와 경계를 적용해요. 접힘·겹침·화면 밖 배치·다른 전체화면 요소 밖에서는 지정을 해제해요                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 패널 위치·높이      | 위와 같은 노드와 VOD 래퍼의 정보 줄 마지막 열 `[class*="content_right"]`·직속 `[class*="_banner_"]`(왼쪽 채팅일 때 같은 marker, 열 폭 `--bcpr-companion-width`). 사이드바 오른쪽은 보이는 `#sidebar`와 같은 부모의 `#layout-body`, 상위 셸이 화면보다 넓지 않을 때만, 채팅 왼쪽·높이는 채팅이 영상 옆 가로 배치일 때만                                                                                      | 채팅 `data-bcpr-side="left"`(CSS order -1), 사이드바 `data-bcpr-side="right"`와 본문 `data-bcpr-sidebar-side="right"`·`--bcpr-sidebar-space`, 채팅 `data-bcpr-height`·`--bcpr-height`. 원래 여백 값은 marker를 뺀 상태에서 읽어요                                                                                                                                                                                                                                                                                                                                                                                                  |
| 앰비언트 효과       | 현재 메인 video를 포함한 최상위 pzp 플레이어 사각형, 같은 플레이어의 `:scope > .pzp-pc__settings[role="menu"]` 기본 메뉴, 확장 멀티뷰의 `[data-bcmv-host="active"]`                                                                                                                                                                                                                                         | 확장 소유 고정 레이어만 배치하고 영상은 축소 캔버스에 그리기만 해요. 원본 노드 스타일·픽셀 값은 다루지 않으며 미확인 시 표시하지 않아요                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 영상 밝기 조절      | 현재 메인 video와 같은 플레이어의 `:scope > .pzp-pc__settings[role="menu"]` 기본 메뉴(광고 영상 제외)                                                                                                                                                                                                                                                                                                       | 메인 video에 `data-bcvb-brightness`와 `--bcvb-brightness`만 적용해 보기용 CSS 밝기만 조절해요. 초기화·100%·OFF에서는 속성을 지워요                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 채팅 입력 자동 숨김 | 최상위 프레임의 `aside#aside-chatting` 직계 자식 중 채팅 목록이나 피버타임 카드(`[data-fever-card]`)가 있는 영역은 제외해요. `_area_` 후보가 여럿이면 편집 요소가 있는 영역을 골라요. 피버타임 카드가 늦게 붙으면 해당 영역의 입력창 표식을 지워요                                                                                                                                                          | 투명 감지 센서 `#cheese-spanner-chat-input-sensor`와 `data-bcia-*` marker·CSS로만 접고 펼쳐요. 입력창이 펼쳐질 때는 채팅 목록의 하단 플로팅 영역(`[role="log"] > [class*="_floating_"]`)도 입력창이 덮는 높이만큼 함께 올려 하단 이동 버튼이 가려지지 않게 해요. `aside#vod-aside`, 서브프레임, 높이 드래그 중에는 적용·펼침을 하지 않아요. 통나무 보상 자동 받기 ON에서는 접힌 입력 영역의 배달 완료 버튼을 그대로 자동 수령하고, OFF에서는 배달 완료 알림 표시 중 입력 영역을 펼쳐요                                                                                                                                             |
| 헤더·배너·목록      | `#header`, `#sidebar`, `#layout-body`와 관측한 역할·클래스·인접 관계                                                                                                                                                                                                                                                                                                                                        | 정확한 대상에만 표시·보정을 적용해요. 단어·넓은 클래스 조각만으로 관련 없는 요소를 숨기지 않아요                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 테마                | 실제 루트 테마와 `--sem-*` 토큰(치지직 안 확장 UI는 `shared/uiTheme.js`의 `--bct-*`로 소비) 또는 확인한 computed style                                                                                                                                                                                                                                                                                      | 테마·노드 교체 시 갱신하고 토큰이 없는 환경에는 정적 기본값을 사용해요                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

셀렉터 배열은 먼저 일치한 체인을 사용하는 계약이에요. CSS의 쉼표 목록으로 합치면 문서 순서 선택으로 바뀔 수 있어요. 모든 셀렉터가 공용 레지스트리에 있는 것은 아니므로 각 기능의 로컬 입력도 함께 확인해요.

2026-11-29 Chrome 158에서 넓은 화면을 종료하면 치지직이 사이드바를 다시 만들며 팔로잉 조회를 두 번 시작했어요. 각각 `/channels/followings/live`에 이어 `/channels/followings?page=0&size=505&sortType=FOLLOW`를 읽고, 응답에 조회 시작 당시의 표시 길이를 적용했어요. 접힌 5개에서 누르는 첫 `더보기`도 조회를 시작해요. 목록 상태 기억은 이 두 단계의 브라우저 자원 타이밍을 관찰해 조회가 끝난 뒤 자동으로 펼쳐요. 같은 버튼을 사용하는 폴더도 복원을 기다리고, 사용자의 직접 클릭은 즉시 원본 버튼이 처리해요.

새 탭에서 목록 상태를 복원할 때는 팔로잉 구역 제목을 계속 표시하고, 원본 목록과 바로 아래 `더보기`는 저장된 상태가 맞춰지면 함께 표시해요. Chrome 158의 시험 목록 205개는 복원 중 5개에서 50개씩 늘어났어요. 구역을 접어 두었으면 구역 버튼만 누르고, 복원이 지연되면 최대 1.2초 뒤 원본 목록을 표시해요.

### 채팅창 후원 메시지 숨김

`chatDonationMessagesHidden`(sync, 기본 꺼짐)은 `features/chatDonationMessages.js`의 CSS로 채팅 목록의 후원 행만 숨겨요. 라이브·팝업은 `aside#aside-chatting [role="log"] > [class*="_wrapper_"] > [class*="_item_"]`, 다시보기는 `aside#vod-aside [role="log"] > [class*="_list_"] > [class*="_item_"]` 안에서 직속 후원 컴포넌트가 있는 행만 대상이에요. 채팅 멀티뷰는 주소를 검증한 칸 문서에 같은 규칙을 적용해요.

2026-11-08에 확인한 메시지 type 10 렌더 분기에서 일반·익명 `CHAT`은 `_container_17em1_`, `MISSION`은 `_container_2dqjk_`와 `_is_message_2dqjk_`, `MISSION_PARTICIPATION`·`PARTY`는 `_container_18byk_` 계열이었어요. 번들 SHA-256은 `42079bfa36455b3b3fd3c1f5ccdf22621cd481edf9d81f97dade421161e7be7e`예요. [치지직 공개 번들](https://ssl.pstatic.net/static/nng/glive/resource/p/static/js/index-BcgE118t.js)

2026-11-15에 확인한 같은 분기에서는 일반·익명이 `_container_120bf_`, 미션이 `_container_1oei1_`과 `_is_message_1oei1_`, 미션 참가·파티가 `_container_baf00_` 계열을 사용해요. 두 번들에서 확인한 계열을 모두 지원하며 클래스의 숫자 줄 접미사는 무시해요. [치지직 공개 번들](https://ssl.pstatic.net/static/nng/glive/resource/p/static/js/index-cg6y1ITV.js)

행·원본 스타일·속성·채팅 데이터는 바꾸지 않으며 OFF에서는 확장 스타일만 제거해요. 일반 채팅·구독·구매·시스템 안내, 상단 고정 미션·랭킹, 영상·음성·후원 기록은 대상이 아니에요.

2026-11-15 Chrome 151의 공개 라이브 채팅 팝업에서 실제 일반 후원 행의 숨김·복원과 일반 채팅의 표시를 확인했어요. 라이브·팝업·다시보기에서 최신 구조의 일반·익명·미션·파티 후원 행을 숨기고 복원하는 검사는 합성 DOM으로 진행했어요. [확인한 채팅 팝업](https://chzzk.naver.com/live/792acf9ca28b42918710327e14b06b68/chat)

### 스트리머 등급과 인증 배지

2026-11-11 실제 Chrome에서 `/service/v1/lives?size=50`의 `channel.verifiedMarkType`이 `PARTNER`·`CHALLENGER`·`null`로 내려오는 것을 확인했어요. 같은 날 `/service/v1/channels/{channelId}`의 비인증 채널 상세에는 실제 프로·루키 등급 대신 `verifiedMark:false`, `verifiedMarkType:null`, `subscriptionAvailability`가 있었어요. `channelType:STREAMING`은 프로 등급이 아니에요. 목록은 `channel`, 동영상은 `channel`, 클립은 `ownerChannel`의 인증 종류를 보존해요.

파트너·챌린저는 확인된 인증 종류로 판정해요. 프로·일반은 실제 등급의 확정값이 아니라 비공식 채널이며 인증 종류가 명시적으로 null인 채널의 공개 구독 지원 여부(true/false)로 구분하고 UI에 기준을 밝혀요. 공식 채널·미지원 종류·필드 누락·실패·채널 ID 불일치는 일반으로 대체하지 않아요. 등급 필터가 켜진 경우에만 필요한 채널 상세를 회차당 최대 20개·동시 4개·요청당 3초로 조회해요. 캐시·한 탐색의 채널 수는 각각 최대 3,000개이고 실패도 캐시해요. 같은 탐색에서 재시도하지 않으며 조건·정렬·경로 변경과 OFF에서 진행 요청을 취소해요. 다음 탐색에서 5분 만료를 확인하고, 현재 탐색의 확인값은 그 탐색 동안 보존해요. 선택은 기존 sessionStorage version 1의 주소별 레코드에 선택적인 `streamerGrades` 배열로 보관하고 허용된 네 값만 복원해요.

등급 상세를 조회하기 전에 확실히 제외되는 검색어·카테고리 후보를 걸러요. 겹친 원본 카드 중 하나라도 조건에 맞으면 해당 채널을 조회 대상으로 두고, 검색 조건을 통과한 미확인 등급도 요청 후보로 남겨요. 전체 방송의 새로고침은 현재 검색·필터를 유지한 채 새 탐색을 시작하므로 만료된 실패를 다시 조회할 수 있어요.

현재 닉네임 렌더러의 인증 마크는 `i._mark_8bw0p_*`에 `_is_partner_8bw0p_*` 또는 `_is_challenger_8bw0p_*`가 붙고 숨은 설명은 공통 `인증 마크`예요. 실제 목록 DOM과 페이지가 로드한 `index-BcgE118t.js`와 같은 이름의 보관 소스에서 공통 렌더러·채팅 닉네임 연결을 대조했어요. 채팅 파서는 현재 작성자 요소 안의 보이는 마크만 사용하고 본문·팝업·공식 마크는 제외해요. 방송자·운영자 역할을 우선하며 파트너·챌린저도 기존 store의 정체성·재사용·중복 방지·읽음 수명을 따라요. 추가 목록 카드는 템플릿의 인증 종류를 그대로 복사하지 않아요. 수정본 확장을 재로드한 실화면 검증과 공개 데이터·기존 화면 관측은 구분해요.

2026-11-14 Chrome의 라이브 채팅 팝업과 [공개 번들](https://ssl.pstatic.net/static/nng/glive/resource/p/static/js/index-cg6y1ITV.js)에서는 같은 렌더러가 `1pcsq` 계열로 바뀌었어요. 인증 마크는 `_mark_1pcsq_81`, 등급은 `_is_partner_1pcsq_81`·`_is_challenger_1pcsq_84`·`_is_official_1pcsq_87`이에요. `shared/data.js`의 DOM 독립 `verifiedMarks`는 이 계열과 앞서 확인한 `8bw0p`만 판별하며, 계열·등급 충돌과 미확인 계열은 확정하지 않아요. 채팅 수집·목록 필터·복제 카드 갱신·닉네임 표시가 같은 정의를 사용해요. 새 카드에 원본 채널의 인증 배지가 남지 않도록 현재 메타데이터의 등급으로 바꾸거나 제거해요.

### 채팅 메시지의 역할과 본문

라이브와 채팅 팝업에서 모아보기는 채팅 패널 안의 메시지 목록이 생긴 뒤 수집을 시작해요. 방송 주소가 먼저 바뀌어 이전 채널의 소식 카드나 커뮤니티 글이 화면에 남아 있어도 채팅 후보에 넣지 않아요. `role="log"`가 없는 구형 목록·고정 공지 목록도 채팅 패널 안에서만 찾아요.

채팅 목록이 문서에 연결된 채 네이티브 패널 밖으로 이동해도 새 목록을 찾아 관찰하고, 초기 대기 중 `role="log"`가 붙어 목록이 확인되면 자식 변경을 기다리지 않아요. 같은 경로의 쿼리·해시 변경과 뒤로 가기 캐시의 동일 문서 복원은 보관 기록·읽음을 유지해요.

문구·닉네임 숨김만 쓰는 탭은 숨긴 동안 행 판정을 쉬고, 돌아오면 현재 목록을 그리기 전에 새로 판정해요. 모아보기나 블라인드 원문 보관을 켜면 그사이에 사라지는 행도 계속 확인해요. 작성 시각 표시는 숨긴 탭에서 쉬되, 라이브 모아보기에는 원래 시각이 필요하므로 두 옵션을 함께 켜면 계속 처리해요. 나중에 붙은 `data-bcmt-time`만으로 문구·닉네임을 다시 판정하지 않아요.

역할을 사용하는 기능 중 문구 숨김만 켜져 있으면 본문이 조건에 맞는 행의 역할을 MAIN에서 확인해요. 이전 수집 결과를 보완하거나 이전 채널에 남은 행을 구분할 때는 문구와 관계없이 확인해요. 복귀 시 같은 이름과 본문이 남아 있어도 역할과 시각을 이전 메시지에서 가져오지 않아요.

확장을 끄거나 교체해 기존 문서에서 처음 확인한 확장 ID가 사라지면, 채팅 도구는 다음 목록 변경이나 재검사 때 관찰을 중단하고 문구 숨김·모아보기·원문 표시를 정리해요. 같은 문서에서 확장을 다시 켜도 이전 도구를 재시작하지 않아요. 탭 숨김이나 일시적인 워커 중단 때는 확장 ID가 유지돼요.

채팅 파서는 기존 MAIN 메시지 브리지에서 검증한 같은 메시지의 `profile.userRoleCode`와 인증 정보를 DOM 배지보다 먼저 사용해요. 2026-11-17에 위 공개 번들의 역할 렌더러와 이모티콘 변환을 대조했어요. 방 역할은 `streamer`(방송자), `streaming_channel_manager`·`streaming_chat_manager`(채널·채팅 매니저), `manager`(플랫폼 운영자), `common_user`(일반 시청자)를 구분해요. 역할은 소문자로 정규화한 확인된 값만 비교하며 문자열 포함으로 새 역할을 추정하지 않아요.

인증 종류는 `PARTNER`·`CHALLENGER`·`OFFICIAL`의 정확한 값을 별도 축으로 유지해요. 기본 수집 대상은 방송자·채널/채팅 매니저·파트너·챌린저예요. 플랫폼 운영자와 공식 인증은 별도 선택 항목이에요. `verifiedMark:true`만으로 파트너를 추정하지 않아요. 방 역할과 인증 정보를 각각 `known`·`missing`·`invalid`로 구분하고 누락된 축만 기존 작성자 DOM 배지로 보완해요. 명시적인 일반 사용자·인증 없음·지원하지 않는 값·충돌은 낡은 DOM 배지로 승격하지 않아요. 브리지 미준비/비대상인 `null`과 현재 네이티브 메시지 판독 실패인 `{message:null}`도 구별해요.

NORMAL 메시지와 클린봇을 꺼 본문이 보이는 `CBOTBLIND` 메시지는 같은 스냅샷의 `originalContent`와 현재 본문이 대응할 때만 확정해요. 본문은 최대 2,000자이며 초과하면 절단본을 쓰지 않아요. 이모티콘은 원문의 `{:token:}`과 같은 메시지 `extras.emojis`의 확인된 URL을 현재 DOM 이미지의 URL·순서·개수와 대조해요. `nng-phinf.pstatic.net`의 네이티브 `?type=f60_60` 변환을 반영하고, 표시용 토큰과 `textKey`는 기존 DOM 규칙을 유지해요. 매핑이 없다고 확인한 빈 맵은 문자 토큰으로 비교하지만 판독 불가·getter·상속·비허용 URL·상한 초과의 `null` 맵은 문자로 추정하지 않아요. 참조 토큰은 최대 64개, URL은 2,048자, 응답 JSON은 32,768자예요. 응답 상한을 넘으면 본문 메타데이터만 미확인으로 두고 식별값은 유지해요.

같은 네이티브 메시지라도 본문이 아직 이전 행의 내용이면 수집·표시 예외 판정을 보류해요. 블라인드 상태도 네이티브 안내가 화면에 도착하기 전의 일반 본문을 새 메시지로 확정하지 않아요. 이미 일치 검증을 마친 수집 기록은 DOM 재사용만으로 철회하지 않으며, 새 `key·user·time`은 새 메시지예요. 같은 식별값의 재마운트·검증된 역할 보강은 기존 recordId·읽음을 유지해요. 수집 주기 전에 제거된 행은 마지막으로 검증한 스냅샷의 작성자·DOM 역할·본문·명시 ID·재사용 신호가 그대로일 때만 그 스냅샷을 보존해요.

작성자·본문·네이티브 식별값이 일치하는 NORMAL 메시지는 읽는 즉시 수집 역할을 반영해요. 화면 배지로 판별한 공지는 임시 기록으로 남기고, 같은 식별값의 역할·인증이 수집 대상에서 제외되는 것으로 확인되면 그 기록을 즉시 철회해요. 네이티브 역할과 화면 역할이 충돌할 때는 화면 배지를 기록에서 제외해요. 패널 표시는 기존 묶음으로 처리해요. 본문 일치가 확인됐고 역할이나 인증 정보가 누락된 행은 같은 식별값을 공유 타이머에서 최대 두 번 다시 읽어요. 뒤늦게 확정된 공지는 최초 관측 순서에 삽입하며 기존 패널 행과 읽음을 보존해요. 최근 관측 순서와 대기 행에는 각각 500개 한도가 있고, 채널 이동·기능 종료에서 정리해요. 누락된 역할의 DOM 보완은 현재 작성자 영역의 보이는 배지와 확인된 명칭을 사용해요. 컨테이너 클래스만 달라졌다면 현재 채팅 목록에서 닉네임 버튼과 본문이 직접 형제인 구조를 확인한 뒤 기존 메시지 속성을 읽어요.

MAIN이 늦게 준비되면 같은 루트·작성자·본문·재사용 신호·충돌 없는 명시 ID를 가진 DOM 수집 기록에 네이티브 식별값을 연결해요. 이때 확인된 수집 역할로 정정해도 recordId·읽음을 보존해요. 메시지 식별값과 네이티브 수집 대상 증거는 별개이며, 누락된 역할·등급의 DOM 보완에만 의존한 기록은 두 축이 모두 알려진 비대상으로 확정될 때만 철회해요. 잘못된 메타데이터나 판독 실패만으로 기존 기록을 지우지 않으며, 이미 네이티브 수집 대상으로 확인했거나 다른 네이티브 식별값이 연결된 기록은 이 정정 대상이 아니에요.

역할·본문 메타데이터 없이 식별값만 제공하는 기존 형식에서는 위 동일성 조건과 기존 DOM 역할까지 같을 때만 식별값을 연결해요. 이 호환 경로는 역할을 바꾸거나 수집 대상 증거를 확정하지 않으며, 실제 본문 불일치로 보류한 스냅샷에는 적용하지 않아요.

모아보기·문구 숨김 예외·닉네임 표시 예외는 같은 역할 판정을 사용해요. 메타데이터를 확인하려고 WebSocket·fetch를 교체하거나 새 권한·네트워크 요청·영구 저장을 추가하지 않아요. 다시보기에서는 라이브 모아보기·블라인드 원문 복구를 활성화하지 않아요.

2026-12-28 치지직 라이브 채팅 팝업과 공개 닉네임 렌더러에서 확인한 배지 판정은 다음과 같아요. 선택한 배지 이미지 후보가 있거나 업적을 선택했거나 모아보기에서 미등록 공통 배지 후보를 발견하면 기존 브리지에 `[author, visibleText, keepOriginal, false, true]`로 요청해요. MAIN은 같은 메시지의 `profile.streamingProperty`에 있는 후원 순위·구독·피버 1위와 활성 `viewerBadges`(구형은 `activityBadges`)를 확인해요. 응답 `badges`에는 표시 이미지 최대 9개(각 500자 이하), 구독 티어·개월 수와 대표 업적 ID 한 개만 담아요. isolated는 작성자 영역과 본문을 재확인하고 배지 이미지의 경로를 비교해요. 두 티어가 공유하는 기본 이미지와 2개월에도 쓰이는 `1m.png`는 구독 정보로 구분하고, 업적은 `activatedAchievementBadgeIds`의 첫 값만 비교해요.

설정 화면을 열 때만 `features/chatTools/badges.js`의 공통 목록에 치지직의 `/commercial/v1/channels/{channelId}/subscription/tiers`와 `/service/v1/badges/assets?badgeType=CHANNEL_ACHIEVEMENT&size=100&page=0` 결과를 추가해요. 두 요청은 쿠키 없이 보내고 5분간 최대 5개 응답을 재사용해요. 다시보기는 공용 영상 상세 조회로 채널을 확인해요. 닫기·이동 시 진행 중인 요청에서 빠지고 조회에 실패해도 기존 선택은 보존해요.

미등록 공통 배지는 모아보기가 켜진 현재 경로의 검증된 NORMAL 메시지에서만 발견해요. 작성자 영역의 이미지와 활성 배지 이미지의 경로가 같아야 해요. `https://ssl.pstatic.net/static/nng/glive/` 아래 `badge`·`icon`·`image`에서 한 단계의 PNG·WebP·GIF 파일만 받아요. 알려진 배지·기본 구독 이미지·외부 호스트·경로 구분자가 섞인 파일명은 제외해요. 기존 파일명 규칙으로 분류하고 나머지는 기타 배지로 표시해요. 현재 문서에서 최대 128개를 새로 인식하고, 일반 창의 local `cheese-spanner:chat-badge-catalog:v1`에는 탭 간 잠금 안에서 최신 목록에 중복 없이 합친 파일 식별자 중 마지막 128개만 남겨요. 읽기·잠금·쓰기 실패 시 현재 문서에서만 사용해요. 이 캐시는 설정 파일에서 제외해요. 일반 창의 배지 편집기가 열려 있는 동안에만 이 키의 변경을 구독해요. 새 통지보다 늦은 최초 조회는 버리고, 다른 탭에서 목록을 갱신해도 사용자가 편집 중인 선택은 유지해요. 시크릿 창은 기기 캐시를 읽거나 구독하지 않으며 배지 선택을 미리 볼 수만 있어요.

#### 다시보기 채팅 모아보기

`vodChatCollectionEnabled`를 켜면 검증된 NORMAL 본문과 역할을 확인한 행에서만 영상 내 시각을 요청해요. 2026-12-27 [다시보기](https://chzzk.naver.com/video/7284936)에서 확인한 구조는 `aside#vod-aside [role="log"] > ._list_tdctj_127 > ._item_tdctj_142`예요. MAIN의 `chatTools/listLayoutPage.js`는 `cheese-spanner:vod-chat-position-request`의 JSON 문자열 `[videoNo, key, user, time]`을 현재 경로·유일한 채팅 목록의 확정된 React 경로·해당 직계 행의 메시지와 대조해요. 일치할 때만 음수가 아닌 정수 `playerMessageTime`(밀리초)을 돌려줘요. isolated는 요청 전후 `data-bcct-vod-position`을 지우고 행과 경로를 재확인해요.

`chatTools/vodCollection.js`가 현재 영상 안에서 작성자 식별값·서버 작성 시각·영상 위치·검증된 본문으로 중복을 판별해요. 패널은 로컬 일련번호를 쓰고 200개씩 표시해요. 최대 10,000건까지 메모리에 유지하고 한도를 넘으면 기존 읽음과 메시지를 보존하고 패널에 알려요. 신뢰된 시간 버튼 클릭만 현재 다시보기 메인 영상의 범위 안에서 `currentTime`을 변경하고 `cheese-spanner:vod-user-seek`를 보내요. 광고 중에는 이동하지 않아요.

### 채팅 닉네임 표시

`chatNicknameHidden`은 sync의 기본 꺼짐 옵션이에요. `features/chatNicknameDisplay.js`는 라이브·팝업의 `aside#aside-chatting`, 다시보기의 `aside#vod-aside` 안 `role=log`에서 네이티브 닉네임 버튼 → 메시지용 작성자 span → 닉네임 span → 공통 ellipsis → text의 직속 경로만 가려요. 2026-11-14 실측은 `_nickname_jbnq0_33` → `_is_message_a6uv5_5` → `_nickname_a6uv5_43` → `_ellipsis_1pcsq_6` → `_text_1pcsq_2`예요. 숨김 예외는 [업무 규칙](business-rules.md#채팅과-댓글)과 위의 공통 네이티브 역할 판정을 따라요. 검증된 메타데이터가 있으면 현재 닉네임 버튼의 `data-bcct-native-nickname-role` 표식으로 표시 여부를 정하고, 메타데이터가 없는 DOM 경로는 같은 ellipsis의 직속 인증 마크와 작성자 span 아래 `wrapper → icon → container → img` 배지의 `alt="스트리머"`·`alt="채팅 운영자"`로 보완해요. 본문·프로필 팝업·다른 채널 이름은 적용 근거가 아니에요.

이름 text를 CSS로 잘라 시각적으로만 숨기므로 배지·본문·원본 노드·접근성 이름·파서의 작성자 판별은 유지해요. 기존 채팅 controller의 변경 행 관찰과 수명주기를 공유하며 별도 observer·메시지별 캐시는 만들지 않아요. 닉네임 옵션만 켜도 라이브·다시보기의 역할 메타데이터를 읽고, OFF·행 제거·루트 교체·SPA·pagehide에서 표식을 정리해요. MAIN이 늦게 준비되면 문구 숨김과 함께 다시 판정해요. 채팅 멀티뷰는 주소가 검증된 칸 문서에 같은 CSS의 DOM 보완 경로를 반영하며 프레임을 새로 만들지 않아요. 모아보기 패널의 작성자 이름은 별도로 숨기지 않아요.

### 채팅 문구 숨김의 목록 보충

2026-11-11 [라이브](https://chzzk.naver.com/live/792acf9ca28b42918710327e14b06b68)에서 목록이 `column-reverse`이고 높이 약 814px에 메시지 27개만 붙는 것을 확인했어요. 위의 같은 공개 번들에서 라이브·다시보기는 `ceil(목록 content 높이 / 31)`개로 원래 목록을 잘라 표시하고, 지난 채팅을 읽는 동안에는 보관 목록 전체를 표시해요. CSS로 문구를 숨겨도 이 표시 개수는 보충되지 않아 위쪽이 빌 수 있어요.

2026-11-14 [다시보기](https://chzzk.naver.com/video/16138146)에서는 목록이 `_list_tdctj_127`로 바뀌어 기존 해시 기반 탐색이 실패하고 숨김 행이 있어도 보충 요청 표식이 없는 것을 확인했어요. 2026-11-12에 확보한 공개 번들도 다시보기의 같은 클래스와 라이브 `_wrapper_1li40_25`, 기존 `/ 31` 계산·목록 effect를 유지해요. 클래스 해시 대신 해당 aside의 `role="log"` 직계 목록(`_wrapper_`/`_list_`)과 직계 하단 표식(`_list_bottom_`)의 구조로 대상을 찾으며, 고정·플로팅 영역이나 중첩된 하단 표식은 허용하지 않아요.

2026-12-27 [라이브 기본 채팅창](https://chzzk.naver.com/live/083c66a5cfce51967bcad5c1b0b86e5d)에서 문구 일치가 없어도 입장·필터 안내 두 행이 숨겨진 채 표시 개수에 포함됐어요. Chrome for Testing 151의 별도 프로필에서 수정본을 로드하고 닉네임 숨김과 입력창 자동 숨김을 함께 켰을 때, 높이 896px에서 31개 중 29개, 781px에서 28개 중 26개 행이 표시됐어요. 안내 숨김을 해제하면 781px에서 기본 26개로 돌아왔어요.

`chatTools.js`는 문구 숨김, 라이브 입장·필터 안내 숨김, [후원 메시지 숨김](#채팅창-후원-메시지-숨김)으로 행 전체가 숨겨진 목록 직계 자식만 한 번씩 세요. 닉네임이나 입력창처럼 행 일부 또는 목록 밖의 요소를 숨기는 기능은 개수에 포함하지 않아요. 안내·후원 숨김만 켜도 본문을 파싱하지 않고 CSS와 같은 선택자로 보충 개수를 계산해요.

라이브·팝업·다시보기에서는 숨김 판정이 끝난 목록에 `data-bcct-hidden-count`와 `cheese-spanner:chat-list-layout-request` 이벤트를 전달해요. MAIN의 `chatTools/listLayoutPage.js`는 이 목록에서 현재 React 트리·해당 목록 ref·원본/표시 배열의 참조·`[원본 배열, 개수, 지난 채팅 열람 여부]` effect와 유일한 개수 state가 일치할 때만 표시 개수 setter를 호출해요. 다시보기 일시정지 등으로 두 후보의 `return` 경로가 같은 현재 루트에 닿으면 루트부터 `child`·`sibling` 연결을 따라 실제로 표시 중인 경로 하나를 확인해요. hook 위치나 함수 이름은 고정하지 않으며 형식이 달라지거나 후보가 모호하면 보충하지 않아요.

[채팅 멀티뷰](security.md#채팅-멀티뷰-프레임)는 준비된 칸마다 입장·필터 안내와 후원 숨김으로 빠진 행을 세고, 최상위 문서의 해당 `iframe` 요소에 같은 이벤트의 `detail`로 개수만 전달해요. MAIN에서 칸의 채널 ID·프레임 주소·실제 문서의 출처와 채팅 경로·전용 스타일·유일한 목록을 다시 확인해요. 칸에 스크립트를 넣거나 본문을 파싱하지 않아요. 목록 교체·크기 변경 때 다시 계산하며 행 숨김을 끄거나 칸을 떠나면 관찰을 멈춰요.

보충은 기존 기본 개수에 숨긴 행 수를 더하되 네이티브 보관 목록과 최대 500개를 넘지 않아요. 원본 메시지·스크롤·DOM 행은 직접 수정하지 않아요. 지난 채팅 열람 중에는 보충을 멈추고, 조건 변경·OFF·root 교체·pagehide에서는 확장 표식을 정리해요. 연결된 같은 목록에서 숨김을 해제하면 현재 높이의 기본 개수로 복원하며, 열람 중 복원도 전체 목록 표시와 스크롤을 유지해요. 상단 고정 메시지·댓글은 이 브리지의 대상에서 제외해요. DOM과 공개 코드 관측, 합성 React 상태 회귀는 수정본을 설치한 실제 Chrome 화면 검증과 구분해요.

## 다시보기 시작·종료 표시

2026-10-25 `/video/15733706`의 제목은 `._container_* > ._row_* > h2._title_*` 구조였고 제목 행은 가로 flex였어요. 2026-10-27 `/video/15859895`·`/video/15876102`에서는 같은 컨테이너의 다음 형제가 상태 줄 `._row_*._status_*`(`display:flex; flex-wrap:wrap; gap:8px 16px`)였고, 카테고리·태그·`._data_*`(조회수, 날짜) 묶음이 들어 있었어요. 날짜는 최근 영상이면 `17시간 전` 같은 상대 표기이고, 마우스를 올리면 원본이 등록일·라이브 시작일 안내를 보여줘요.

원본 날짜 묶음 `._data_*`는 `position:relative`이고, 마우스를 올리면 `._data_*:hover ._label_*`(자손 선택자)로 안내를 띄워요. 안내는 묶음의 오른쪽 끝(`right:0`)에 맞춰져요. 2026-10-28 연령 제한 다시보기 `/video/15839852`에서는 날짜 뒤에 `span._count_` 배지(svg와 숨은 글자 `span.blind "19"`)가 하나 더 있었어요. 순서는 `조회수 · 날짜 · 19 배지 · (숨은 안내)`예요.

상세의 현재 `videoNo`와 제목이 일치하면 `#cheese-spanner-vod-broadcast-range`를 상태 줄에 붙여요.

- 원본 날짜는 공개 시각 기준이라 절대 표기(`10.25`), 상대 표기(`17시간 전`), 자정 뒤 공개면 시작일과 다른 날짜가 될 수 있어요. 원본 날짜는 조회수 뒤의 첫 번째 "글자만 있는" `._count_`로 찾아요. 마지막 `._count_`를 날짜로 보면 연령 제한 영상에서 19 배지를 숨기게 돼요. 어느 경우든 원본 날짜에 `data-cheese-spanner-vod-date-hidden`을 붙여 숨기고, 범위를 원본 날짜 바로 뒤에 넣어요(`data-bcbc-placement="native-date"`). 그래서 배지 등 뒤 항목의 순서가 유지돼요. 원본 글자는 바꾸지 않고, 원본의 구분점(`._count_ + ._count_::before`)과 같은 점을 범위 앞에 그려요. 범위 뒤에 오는 `._count_`(19 배지)는 원본 형제 선택자가 닿지 않으니 같은 점을 확장 CSS로 그려요.
- 표시는 `10.25(일) 17:56 ~ 23:08`처럼 시작 날짜·요일을 항상 붙이고, 올해가 아니면 연도를 포함해요. 종료가 다른 날이면 같은 형식의 날짜·요일을 붙여요(`10.26(월) 17:59 ~ 10.27(화) 00:02`).
- 범위가 사라지면(옵션 OFF·라우트 이탈·제목 불일치) 숨김을 바로 풀어요.
- 날짜 묶음에 조회수와 배지뿐이고 글자만 있는 날짜가 없으면, 날짜가 없는 것으로 보고 상태 줄의 마지막 묶음으로 둬요(`status-row`).
- 상태 줄이 없으면 제목 행 아래 한 줄로 두고(`below-title`), 상태 줄이나 원본 날짜가 나중에 렌더링되거나 바뀌면 다시 배치해요. 정확한 시각은 `<time datetime>`에 둬요. 원본 제목·정보 노드는 옮기지 않으며, 클래스의 배포 해시는 고정하지 않아요.

같은 날 공개 GET `/service/v2/videos/15733706` 응답은 `videoType: REPLAY`, `liveOpenDate: 2026-10-17 17:07:39`, `duration: 34711`, `publishDate: 2026-10-18 02:55:46`이었고 별도 종료 필드는 없었어요. 기본 시작 시각은 분할 시간축의 `segmentStartMs`예요. 표시할 구간의 시작에 영상 길이를 더해 종료를 구하고(이 사례의 기본값은 다음 날 02:46:10), 영상 길이 기준임은 `aria-label`에 밝혀요. 업로드 시각을 종료로 대신하지 않으며, 길이 누락·잘못된 값은 종료 `확인 불가`예요.

2026-12-27 [4부](https://chzzk.naver.com/video/16860946)가 [5부](https://chzzk.naver.com/video/16861242)보다 늦게 공개되어 `nextVideo` 순서로 계산한 두 구간이 각각 51시간 4초, 17시간 4초 일렀어요. 다시보기 방송시각이 켜져 있으면 `vodBroadcastClock.js`가 현재 영상의 유일한 네이티브 채팅 목록에 `cheese-spanner:vod-chat-clock-request`를 보내요. MAIN의 `chatTools/listLayoutPage.js`는 현재 React 경로의 `videoNo`를 대조하고 목록 직계 자식 최대 24개에서 `chatMessage.time - playerMessageTime`(밀리초)이 서로 다른 재생 위치 3곳 이상에서 모두 같을 때만 영상 번호·시작 시각·가장 늦은 재생 위치를 돌려줘요. 임시 속성 `data-bcbc-chat-clock`은 요청 전후에 지워요.

영상 번호·현재 경로·재생 범위와 날짜를 확인한 시작 시각은 그 영상에서 한 번만 확정해요. 기존 계산과 다르면 플레이어 시계와 시작·종료 표시에 적용해요. `보정됨` 문구와 보정 전후 시각 설명은 영상 아래 시작·종료 시각 옆에만 붙여요. 채팅 타임스탬프·방제 이력 매칭·재생 위치는 유지해요. 채팅을 추가 조회하거나 저장하지 않고, 확인할 수 없는 동안에는 기본 계산을 유지해요. 방송시각 OFF·영상 전환 때 보정값을 버려요.

## 네이티브 VOD 이어보기

2026-10-01 공식 공개 `index-VdvK-ysl.js`를 실행하지 않고 읽어 확인했어요. 네이티브 첫 play는 명시적 `currentTime`을 우선하며, 없으면 상세의 `watchTimeline`을 사용해요. 남은 길이가 10초 이하이거나 영상 길이 밖인 watchTimeline은 0으로 돌아가요. POST `/polling/v1/watch-event/video`의 `payload.positionAt`은 위치 입력이고 GET `/service/v3/videos/{videoNo}`의 `watchTimeline`은 복원 입력이에요. 실제 로그인된 요청 payload·다음 응답·첫 이벤트 순서는 이번 브라우저 도구로 수집하지 않았어요.

채팅 자동 복구의 새로고침·위치 전달 경로는 제거됐어요. 이전 문서가 남긴 `betterchzzk:vod-chat-resume`·`betterchzzk:vod-chat-reload:` 값은 현재 런타임에서 읽거나 적용하지 않아요. 이를 지우기 위한 별도 사이트 저장소 정리 스크립트는 추가하지 않아요.

### 생방송 이어보기 핀

`vodLiveResumeEnabled`(sync, 기본 켜짐)는 isolated `features/vodLiveResume.js`가 `/video/{videoNo}`에서만 실행해요. 공용 `shared/vodDetailStore.js`로 `/service/v2/videos/{videoNo}` 상세와 [시청 기록](#시청-기록-저장과-명령) 스냅샷을 `vodBroadcastClock.js`와 공유하고, `shared/vodTimeline.js`·`shared/vodLiveResumeModel.js`로 `videoType: "REPLAY"`, 채널 ID 일치, 60초 이내 `liveOpenDate` 일치(`liveId` 충돌 거부)와 완전한 분할 세그먼트 시간축을 검증해요.

- 핀 레이어 `#cheese-spanner-vod-live-resume-layer`는 `.pzp-pc__bottom > .pzp-pc__progress-slider` **앞**(`slider.before`)에 붙여 댓글 챕터의 인접 형제 선택자(`[data-bcvc-chapter-slider] + [data-bcvc-chapter-controls]`)를 보존해요. 재생바 앵커는 실제 전환(`.1s ease-in`)이 적용되는 `.pzp-ui-progress__wrap .pzp-ui-progress__bg`의 높이와 상단을 `ResizeObserver`로 추적해요.
- `.pzp-pc--adbreak`·`.pzp-pc--beforeplay`·`.pzp-pc--ended`·`.pzp-pc--dialog`에서는 숨기고 이동을 막아요.
- 신뢰된 핀 클릭은 `Math.max(0, cutoffSeconds - 8)`로 `video.currentTime`을 옮기고 `cheese-spanner:vod-user-seek` 이벤트를 발행한 뒤 핀을 제거해요. 재생·탐색이 `cutoffSeconds - 15` 이상에 도달해도 핀을 제거하며, 일반 탭에서는 `cheese-spanner:vod-live-resume-consumed:<videoNo>`에 `true`를 기록해요. 진입 시 `currentTime >= cutoffSeconds - 30`이면 처음부터 표시하지 않아요.

## 다시보기 멀티뷰의 재생과 시간축

Isolated에서 GET `/service/v3/videos/{videoNo}`의 응답 번호·채널·공개 `REPLAY`를 확인해요. `ABR_HLS`의 보조 재생에는 재생 키가 필요해요. 치지직이 `liveRewindPlaybackJson`을 제공하는 공개 다시보기는 영상 ID·길이·공개 재생 상태가 일치하는 HLS 응답을 사용해요. 상세 정보가 영상 길이를 정수 초로 주면 리와인드 길이를 초 단위로 반올림해 대조하며, 리와인드 응답 길이는 상세보다 최대 10초 짧거나 2초 긴 범위까지 허용하고(2026-11-26 공개 리와인드 표본에서 `meta.duration`이 실제 HLS 길이·상세보다 세그먼트 1개 이상 짧은 사례 반영), 플레이어에는 원래 정밀도의 값을 전달해요. 방송 시작은 `liveOpenDate`, 구간 끝은 시작에 영상 길이를 더한 값이며 시작 포함·끝 제외예요. 분할 가능성이 있거나 종료 시각이 길이와 충돌하는 응답은 시각 확인 불가예요. 실제 플레이어 길이와 응답 길이의 차이가 2초를 넘는 경우에도 동기화하지 않아요.

채널을 선택한 순간의 메인 미디어 ID·재생 위치·길이를 읽고 상세 응답과 대조해 후보의 기준 방송 시각을 정해요. 메인 종료점에서도 타임라인을 읽고 공통 구간으로 돌아갈 수 있어요. 이동할 목적지는 해당 구간 끝보다 앞서야 해요.

채널 검색은 `/service/v1/search/channels`의 채널 ID를 검증해요. `/service/v1/channels/{channelId}/videos`의 `LATEST`·`REPLAY` 목록에서는 메인 방송 시작보다 이전에 게시된 항목을 건너뛰어요. 상세 응답에서 선택한 채널과 두 영상의 방송 구간이 실제로 겹치는지 확인해요. 경계 시각만 같은 경우 겹치는 구간은 0초예요.

공개 다시보기의 구간 검증과 재생 지원 판정은 별도로 해요. 검색과 재생은 같은 함수로 리와인드의 HLS 주소와 화질 트랙을 검증해요. 재생 목록은 `ex-nlive-slitvod-streaming.navercdn.com`과 `light-slit.akamaized.net`의 HTTPS `/chzzk/` 경로에 있는 `.m3u8` 파일을 허용하고 서명 쿼리를 유지해요. 리와인드 소스가 없고 `vodStatus`가 `UPLOAD` 또는 `NONE`이면 재생 준비 중으로 안내해요. 주소로 추가한 항목은 같은 자리에서 다시 시도할 수 있어요. 채널 검색은 방송 시간이 겹치는 재생 가능한 후보를 우선하고, 그런 후보가 없으면 준비 중과 미지원 형식을 구분해요. 조회 실패와 방송 시각 미상도 각각 안내해요. 주소가 달라도 이미 추가한 미디어 ID와 같으면 중복 항목의 임시 칸을 즉시 정리해요.

MAIN에서는 `#player_layout.chzzk_player.type_vod`에 속한 원본 플레이어와 현재 미디어 ID를 확인해요. 탭 문서에서 검증한 SDK의 보조 슬롯을 최대 다섯 개까지 재사용하고, 동기화 기준은 원본 하나에 연결해요. 보조의 `vod3:` 소스는 자신의 미디어 ID·재생 키·암호화 형식으로 만들어요. `liveRewindPlaybackJson`을 쓸 때는 확인된 치지직 CDN의 HLS 주소와 화질 정보만 뽑아 보조 `live:` 재생기에 넣고 로딩을 시작해요. 재생 주소와 키는 메모리에서만 사용해요. 삭제 때 네이티브 소스를 비우고 진행 중이던 로딩·재생이 끝나며 버퍼가 비어야 슬롯을 재사용해요. `currentSrc` 문자열 자체는 해제의 판정 기준이 아니에요.

동기화 전환 명령은 기존 `cheese-spanner:vod-multiview:command`의 `{action:"sync", request, enabled}`이며 `enabled`는 boolean만 허용해요. 현재 패널·경로·메인과 보조 미디어 소유, 재생 준비 및 진행 중인 로딩·탐색·play 요청이 없는지 확인해요. 상태 응답의 `syncEnabled`와 `canToggle`을 받은 뒤 목록 아이콘을 갱신해요. 동기화가 꺼져 있어도 미디어 소유·경로·정리 경계는 유지하며, 사용자 동작은 [다시보기 멀티뷰 규칙](business-rules.md#다시보기-멀티뷰)을 따라요.

단독 듣기는 같은 브리지의 `{action:"solo-start", request}`로 현재 보조 요청 또는 메인(`null`)을 선택하고 `{action:"solo-stop"}`으로 해제해요. MAIN에서 메인과 보조의 현재 소스·재생 상태를 확인한 뒤 네이티브 플레이어의 음소거·볼륨을 조절해요. 적용·해제 결과는 패널의 `cheese-spanner:vod-multiview:solo-status` 이벤트로 알려요. 복원은 같은 미디어가 임시로 적용한 값을 유지할 때 그 값에만 수행해요.

## 광고 판단·소스·일정 계약

2026-09-29의 공개 배포 코드 정적 확인과 최소 자동 모델에 연결한 계약이에요. 실제 Chrome의 광고 배정·React 객체·본영상 진행은 이번에 측정하지 않았어요. MAIN의 전역 진입은 `JSON.parse`, `Object.defineProperty`, `WeakMap.prototype.set` 세 곳이에요.

- 표시 판단은 `/live/`·`/video/`에서 `code: 200`, `message: null`과 두 boolean을 요구해요. 명시적 `content.playerAdDisplayResponse`는 입력 문자열 65,536 UTF-16 code unit 이하에서 `preRoll/midRoll`만 false로 바꾸고 `postRoll`·`media`·기타 필드를 보존해요. 구형은 2,048 이하이며 content의 유일한 키 `livePlaybackJson` 안에 `liveId/chatChannelId` 두 boolean만 있어야 해요. 명시적 형태가 있으면 잘못돼도 구형으로 대체하지 않아요. reviver·오류·일반 재생 정보는 원본 동작을 유지해요.
- 직접 소스는 광고 컨트롤러 API, `setVideoScheduleInfo/handshakeVersion/initAd`, 자체 데이터의 비어 있지 않은 `adScheduleId`, 현재 경로와 `chzzk_live/chzzk_video` 일치, 연결된 CHZZK 영상 소유를 함께 확인해요. 어댑터는 실제 video·root·공개 getter의 동일성을 재확인해요. 연결 전 후보는 컨트롤러의 최초 네이티브 `initAd` 진입 전에 한 번 판단하고, 원본 초기화에 들어간 소스는 다시 비우지 않아요. 확인된 `glad:` URI도 현재 광고 컨트롤러 소유를 요구해요.
- 설정 확정 전에 연결된 직접 소스는 ON이 된 뒤에만 `initAd`를 감싸요. 2026-12-12 공개 플레이어에서 확인한 컨트롤러의 `_client`와 요청의 `_pendingLoadModulePromise`가 `null`, 요청의 `_handshakeVersion`·`_lastRequest`·`_client`가 자체 데이터로 `undefined`일 때만 초기 상태로 판단해요. 초기화가 진행됐거나 상태가 불명확하면 원본을 통과시켜요. OFF에서는 확장 래퍼가 남아 있는 컨트롤러의 원래 `initAd`를 복원하고 이후 대입은 그대로 전달해요.
- NLiveCast는 직접 소스형 필드보다 먼저 구분해 바깥 객체를 유지해요. 확인된 생성자 상수·prototype·필수 초기화 필드와 현재 소유가 맞을 때 자체 writable/configurable 데이터 `linearAdRequest`의 검증된 내부 요청만 생략해요. 추가 필드는 허용하며 내부 요청이 없으면 바깥 초기화는 그대로 진행해요.
- 독립 라이브 일정은 네이티브 WeakMap 등록·manager API, 현재 채널 props·양수 안전 정수 `liveId`, 같은 React 컴포넌트 첫 두 ref(위치 변경 시 최대 48개 hook 안의 유일한 인접 ref 쌍)의 광고용 video/container, 현재 표시 정보와 연결 상태를 확인해요. 비어 있지 않은 문자열 `adUnitId`와 배열 `adSources`를 가진 항목에서 소스만 비우고 항목·순서·시간·원본은 보존해요. 현재 등록·소유가 불명확하면 알려진 ID도 원본 통과예요.
- 모든 항목의 `adSources`가 비워지면 `loadWithAdSchedule`이 성공한 뒤(비동기는 Promise 이행 뒤) 호출자가 아직 시작하지 않은 일정만 한 번 일찍 시작해 카운트다운·암전을 방지해요. 조기 시작과 결과 재사용 직전에는 `loadWithAdSchedule`·`startAdSchedule` 두 래퍼, 일정 세대, 방송(`channelId`·`liveId`), 영상·컨테이너·WeakMap 등록과 빈 소스 상태가 그대로인지 확인해요. 달라지면 이후 호출은 원본에 맡겨요.
- 비동기 조기 시작이 진행 중일 때 들어온 같은 일정의 시작 호출들은 하나의 Promise로 결과를 받아요. 조기 시작이 거부되면 위 조건을 다시 확인하고 대기 중인 첫 호출의 인자로 원본을 한 번만 실행해요. 대기 호출이 없거나 조건이 바뀌면 재시도하지 않아요. 조기 시작 성공 후에는 같은 일정의 중복 호출에 원래 결과를 반환해요.
- 라이브 주소의 채널은 일반 `/live/{channelId}`와 간편 `/live/{channelId}/simple`에서만 읽고 마지막 `/` 하나는 허용해요. `/chat`, 간편 플레이어 아래의 추가 경로와 다른 하위 경로는 독립 일정 처리에서 제외해요. 간편 경로도 현재 채널·React ref·SDK 등록과 적용 직전 경로 재검증을 그대로 요구해요(2026-11-08 누락 보완).
- 공유 표시 정보의 중간 일정은 위 컴포넌트 소유와 별도로 `props.player.adsController/viewSlot`, 그 슬롯에서 관측한 다른 manager, 현재 공유 정보의 객체 동일성과 본영상 소유를 모두 요구해요. 별도 광고용 video와 본영상 어댑터는 서로 다른 책임이에요. 등록·video·props·라우트가 바뀌면 호출 때 다시 확인해요.

라이브 PiP로 같은 본영상을 계속 재생하며 홈·목록 등으로 이동한 경우에는 현재 주소 대신 검증된 플레이어 연결로 독립 중간 일정을 판단해요. 광고 컴포넌트의 두 ref·유효한 채널/liveId·서비스와 원래 등록에 더해, `props.player.adsController`의 실제 영상이 `.chzzk_player.type_live.pip_mode`에 속하고 본영상 레이아웃과 광고 wrapper가 같은 부모여야 해요. 적용 직전 영상·컨트롤러·배치·PiP 상태를 다시 확인해요. 다른 라이브 주소와 채널이 충돌하거나 관계를 확인할 수 없으면 통과해요. 이 예외는 홈 JSON·직접 소스·목록 미리보기의 처리 범위를 넓히지 않아요.

등록은 관측한 원래 WeakMap의 현재 값이 같은 manager인 경우에만 유효해요. 다른 map의 같은 컨테이너 키 쓰기는 영향을 주지 않고, 원래 등록의 삭제·교체는 독립·공유 일정 모두 원본 통과로 처리해요. 동일한 광고 컴포넌트를 가리키는 React owner/alternate의 소유·채널·방송·서비스가 불일치하거나 읽을 수 없으면 과거의 유효한 후보만 골라 승인하지 않아요. 적용 직전에도 제한된 후보와 연결 관계를 다시 확인해요.

2026-10-17 소변경 보강에서 기존 첫 두 ref 경로는 긴 후속 hook에 의존하지 않아요. 이동한 쌍은 비인접·중복·순환·접근자·상한 초과를 거절하고 관측한 hook 연결과 ref를 적용 직전에 다시 확인해요. 기존 최대 8단계 조상·alternate 목록에 새 충돌 후보가 생겼는지도 다시 확인하며 무관한 일반 상태 변경은 제외해요. 안내의 네 문구/선택 조합·단일 false 호출·중립 래퍼 상한과 공개 코드 근거는 [보강 기록](https://github.com/neder2/cheese-spanner-internal/blob/main/archive/product-docs/2026-11-11/1.4.8/docs/measurements/ad-popup-resilience-2026-10-17.md)에 있어요.

원래 receiver·인자·반환값·동일 Promise·예외와 뒤에 설치된 wrapper를 보존해요. 옵션 미확정·OFF에서 늦게 호출돼도 원본을 통과시키며 OFF 뒤 같은 문서에서 재활성화하려면 새 문서가 필요해요. 지원 API·등록·소유 경계에 도달하지 않는 파서/전달 경로는 현재 미지원이에요. 네트워크·암호화·바이트·스타일 API나 계정 응답을 바꾸는 경로는 현재 구현에 없어요.

기존 상태 속성은 `active`, `reloadRequired`와 6개 처리 카운터로 유지해요. `changedParses`는 변경된 파싱 호출당, `blockedVodSources/blockedLiveSources`는 null 해제가 정상 반환한 호출당, `blockedLiveSchedules`는 일정 변환 호출당, `blockedLivePreRollSchedules`는 그중 기존 확인 입장 ID가 포함된 호출당, `blockedWrappedLiveRequests`는 내부 요청을 생략한 읽기당 증가해요. 한 일정의 여러 항목을 따로 세지 않고 새 ID를 입장 광고로 추정하지 않아요. 일정 카운터는 원래 load 직전 증가하므로 네이티브 load 예외나 실제 차단 성공 횟수와 같지 않아요.

재생 조작의 본영상 후보는 `NATIVE_AD_MEDIA_SELECTOR`(`[data-role="imaAdContainerEl"]`·`[data-role="gvAdContainerEl"]`·`#preAdPlayerWrapper`·`#midAdPlayerWrapper`) 아래 video를 빼요. isolated `content.js`와 MAIN `features/autoQualityPage.js`가 같은 리터럴을 두고 `tests/release-safety.test.js`가 일치를 확인해요. 2026-11-05 공개 번들 기준 라이브 프리롤은 본 플레이어보다 먼저 `#preAdPlayerWrapper`(광고용 contentVideo `#preAdContentPlayer`와 광고 컨테이너)를 마운트하고, 미드롤은 `#live_player_layout` 바깥 형제 `#midAdPlayerWrapper`(더미 `#midPlayer`)를 inline `display`로 보이거나 숨겨요. 미드롤 동안 본영상은 `.miniplayer`로 계속 재생돼요. 라이브 광고 구간 신호 `isLiveAdBreakActive`는 프리롤 wrapper 존재 또는 미드롤 wrapper의 계산된 `display`가 `none`이 아닐 때예요. `isNativeAdBreakActive`는 여기에 본영상 pzp 루트(`.pzp-pc`)의 `pzp-pc--adbreak`(다시보기 IMA·GV 광고)를 더해요. 이 구간에 네이티브 Space/K·M은 광고 일시정지·음소거로 가요. 볼륨 provider(`shared/volumeControls.js`·`volumeControlsPage.js`)도 같은 리터럴과 판정 사본을 두고, 휠은 볼륨 컨트롤 위에서 소비하려는 순간에만 판정해요.

## 패널 너비·높이 저장 형식

확장 local 저장소의 `betterchzzk:panel-resize:sidebar-width:v1`, `betterchzzk:panel-resize:chat-width:v1`, `betterchzzk:panel-resize:chat-height:v1`은 각각 `null` 또는 1~8192 범위의 유한한 정수 CSS px을 저장해요. 높이는 240px 이상, 확장이 높이를 지정하지 않은 원래 표시 높이 이하로 제한해 보여 줘요. `null`은 확장 너비 지정을 해제한다는 뜻이며, 실제 표시 너비는 현재 화면의 가용 공간으로 제한해요. 숫자 문자열은 변환하지 않고 누락·잘못된 값은 해당 영역만 기본으로 읽어요. 읽기만으로 저장값을 고치지 않아요.

세 키를 독립적으로 쓰며 드래그 확정과 더블클릭 기본 복원, 옵션의 `저장한 채팅·사이드바 크기 초기화`만 저장해요. 콘텐츠 문서의 쓰기는 아래 설정 저장 큐를 거쳐요. 초기화는 현재 표시가 이미 기본이어도 해당 키에 null을 써요. 접힘·창 크기 변경·기능 OFF·취소는 저장값을 덮지 않아요. 새 문서에서 저장값을 읽고, 다른 문서 변경을 즉시 반영하는 이벤트·확장 메시지·구독은 사용하지 않아요. 같은 문서의 BFCache 복귀와 옵션 재활성화는 메모리 선택을 유지해요.

접근 오류나 API 부재에서는 현재 문서의 메모리로 조절을 이어가고, 읽기 실패를 기본값으로 덮어쓰거나 실패한 쓰기를 자동 재시도하지 않아요. 다음 명시 조절은 다시 저장할 수 있어요. 이전 개발용 sessionStorage 키 `betterchzzk:panel-resize:v1`은 읽기·쓰기·삭제·자동 이전하지 않아요.

## 설정 저장 큐

백업 대상 설정을 쓰는 모든 writer는 확장 출처 Web Lock `cheese-spanner:options-storage` 안에서 써요. 옵션 페이지·서비스 워커는 직접 잠그고, 치지직 콘텐츠는 `CheeseSpanner.utils.settingsStoreSet(area, values, expected?)`로 워커에 요청해요.

- 요청: `{type:"cheese-spanner:settings-store",version:1,area:"sync"|"local",values,expected?}`. 최상위 필드는 이 다섯 개만 허용해요. `values`는 1~8개 키예요.
- 발신자: 같은 확장 ID, 음이 아닌 정수 `tab.id`, `frameId` 0, `sender.url`의 출처가 정확한 `https://chzzk.naver.com`(자격 증명 없음).
- 허용 키: sync는 `betterchzzkPinnedFollowingChannelIds`(최대 64개, 중복 없는 채널 ID), `betterchzzk:following-folders:v1`(폴더 모델 `parseState` 통과), `skipSeconds`·`ambientIntensity`·`videoBrightnessLevel`·`followingPreviewSoundEnabled`·`chatKeywordFilterEnabled`·`chatKeywordFilterWords`·`chatKeywordFilterApplyMode`·`chatKeywordFilterMatchMode`·`chatKeywordFilterExactWords`·`chatToolsCollectionBadges`(옵션 정규화와 같은 값). local은 팔로잉 목록 펼침 선택 `betterchzzk:following-list-state`, 세 패널 크기 키, `betterchzzk:chat-multiview:v1`(채팅 멀티뷰 모델 `parseConfig` 통과), `betterChzzkMultiviewDelay:{32자리}`(`{version:1,delaySeconds}` 또는 `{version:2,basis:"live-edge-clock",delaySeconds}`), `betterChzzkMultiviewQuality:{32자리}`(0~8640 정수). 그 밖의 키는 `key-not-allowed`예요.
- 채팅 문구 조건: `chatKeywordFilterApplyMode`는 `all`(기본)·`individual`, `chatKeywordFilterMatchMode`는 `contains`(기본)·`exact`예요. `chatKeywordFilterExactWords`는 개별 조건에서 완전 일치로 비교할 문구 목록이며 기본 빈 문자열이에요. 나머지는 포함이고 일괄 적용 중에도 문구별 목록을 보존해요. 문구 두 목록 모두 기존 최대 50개·100자·2,000자 검증을 따르며 기존 설정 백업에 포함돼요. 메뉴는 다섯 키의 raw 기대값을 함께 보내고, 옵션 화면의 문구·개별 조건 편집은 두 키를 함께 소유해요.
- `expected`: `{키: {value}|{absent:true}}`. 잠금 안에서 최신 값을 읽어 다르면 쓰지 않고 `{ok:false,error:"conflict",current}`로 응답해요.
- 응답: `{ok:true}` 또는 `{ok:false,error}`. 오류는 `untrusted-sender`, `invalid-request`, `key-not-allowed`, `invalid-value`, `conflict`, `multiview-limit`, `storage-read-failed`, `storage-write-failed`, `unexpected-error`이고 클라이언트는 응답이 없으면 `unavailable`로 reject해요.
- 순서: 워커 안에서 도착 순서대로 처리한 뒤 잠금을 얻어요. 시청 기록·카테고리 제외·새 기능 안내 큐와 분리돼요.
- 고정 채널 목록: 사이드바는 마지막으로 읽은 원본 값을 `expected`로 보내고, `conflict`면 `current`에 이번 고정·해제 한 건만 다시 얹어 최대 3회 다시 보내요. 실패하면 그 조작만 화면에서 빼고 `chrome.storage`에 직접 쓰지 않아요.
- 옵션 페이지 저장: 클릭 시점에 이 화면이 소유한 키(직접 조작한 컨트롤과 기준값과 다른 키, 배속 단축키 3개는 묶음)를 정하고, 잠금 안에서 최신 값을 다시 읽은 뒤 그 키만 써요. 저장 기록에 없던 키는 현재 실효값으로 함께 써요. 건드리지 않은 키는 다른 곳의 최신 값을 유지하고 `sync` 변경 통지로 폼과 기준값을 갱신해요. 같은 키가 다른 곳에서도 바뀌었으면 이 화면에서 고른 값을 저장하고 저장 메시지로 알려요. 저장이 실패하면 기준값을 바꾸지 않아요.
- 방송 알림 대상(`betterchzzk:live-start-channels`)은 방송 큐의 순서를 유지하면서 읽기-수정-쓰기 구간만 같은 잠금 안에서 해요. 채널 정보 조회는 잠금 밖에서 먼저 해요.

팔로잉 목록 펼침은 워커가 잠금 안에서 바뀐 항목만 기존 값에 합쳐요. 멀티뷰의 채널별 화질과 딜레이는 각각 최대 4,000개까지 저장해요. 한도에서 기존 채널 값은 갱신할 수 있고 새 키를 더하는 설정 요청과 파일 가져오기는 쓰기 전에 거부해요.

## 라이브 멀티뷰 수동 저장 목록

일반 라이브 최상위 탭의 설정 패널은 워커에 `cheese-spanner:live-multiview-preset` 메시지로 `list`, `save`, `delete`를 요청해요. 워커는 현재 탭 주소와 요청의 채널을 대조하고, 최대 6개의 중복 없는 채널 ID·표시명을 `cheese-spanner:live-multiview-preset:v1`에 보관해요. 쓰기는 직렬로 처리하며 확인한 이전 목록과 달라지면 충돌을 반환해요. 열기만 하면 저장 후보를 표시하고, 사용자가 개별 채널을 추가해야 기존 탭의 재생 경로로 이어져요.

## 설정 파일

파일은 UTF-8 JSON, 1 MiB 이하예요. 최상위는 정확히 `kind:"cheese-spanner.settings-backup"`, `formatVersion`(기본 파일은 1, 제외 목록을 담은 파일은 2), `extensionVersion`(32자 이하), `createdAt`(양의 밀리초), `sync`, `local`이에요.

| 위치    | 구역                                                                                                                                                                                                         |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sync`  | `options`(옵션 키→값, 알 수 없는 키는 무시 목록), `pinnedChannelIds`(배열), `followingFolders`(폴더 상태)                                                                                                    |
| `local` | `panelSizes`(`sidebarWidth`·`chatWidth`·`chatHeight`: null 또는 정수), `liveStartChannels`(방송 대상 배열), `multiviewDelays`·`multiviewQualities`(32자리 채널 ID→값, 각 4000개 이하), `chatMultiview`(구성) |

`sync.options.chatToolsCollectionBadges`는 중복 없이 쉼표로 구분한 배지 선택 문자열(최대 400개·UTF-8 7,500바이트)이에요. 공통 종류, 구독 티어와 선택 개월 수, 업적 ID, 발견한 공통 이미지 식별자(`img.디렉터리.파일명.확장자`), 자동 선택할 카테고리(`auto-`로 시작하는 허용 키)를 [설정 스키마](../shared/settings.js)로 검사해요. 빈 문자열은 선택 없음이고 누락 시 기본값은 `broadcaster,manager,partner,challenger`예요. 자동 선택을 켠 카테고리는 규칙만 저장해요. 예전 설정에 개별 ID가 함께 있으면 저장할 때 중복을 제거해요. 구독·업적 조회가 실패해도 저장된 ID로 카테고리를 확인해 해제하고, 규칙을 끌 때는 현재 확인한 나머지 항목을 개별 선택으로 남겨요. 모아보기에서는 신뢰된 저장 클릭에서 처음 읽은 값 또는 부재를 기대값으로 보내요.

버전 2에는 `local.categoryExclusions` 배열이 있으며 각 항목은 유형·ID·이름만 담아요. 현재 버전은 두 파일 형식을 모두 읽고, 버전 1만 지원하는 확장은 버전 2 파일을 거절해요. 목록을 합치기로 선택하면 기존 항목과 겹치는 개수·추가 개수를 미리 보여 주며 목록 변경 뒤에는 다시 확인해요. 다른 구역은 선택이며 없는 구역은 현재 값을 유지해요. 알 수 없는 최상위·구역 필드, 잘못된 값, 단축키 중복 같은 옵션 조합 오류는 파일 전체를 거부해요. 방송 대상 항목은 `channelId`(소문자 32자리), `channelName`(앞뒤 공백 없음, 100자 이하), 선택 `channelImageUrl`(허용 이미지 URL), `notify`·`autoOpen` boolean만 허용하고 최대 32개예요.

옵션 페이지만 `{type:"cheese-spanner:settings-backup",version:1,action}`을 보내요. `export`는 `{ok:true,backup,omitted}`이고, 읽지 못했거나 4000개를 넘는 멀티뷰 구역은 일부만 넣지 않고 통째로 빼 `omitted`에 `multiviewDelays`·`multiviewQualities`로 알려요. `preview`(`backup`)는 `{ok:true,fingerprint,summary,ignoredOptionKeys,changes}`예요. `summary.permissionOptionKeys`는 파일이 꺼짐→켜짐으로 바꾸는 권한 필요 옵션이고, 현재 켜져 있지만 파일이 바꾸지 않는 옵션은 권한 요청 대상이 아니에요. `summary.keptOffOptionKeys`는 그 가운데 사용자가 켜지 않기로 고른 옵션이에요. `apply`(`backup`, `fingerprint`, 선택 `disabledOptionKeys`: 파일이 켜려는 권한 필요 옵션에만 적용하고 현재 켜진 옵션은 끄지 않아요)는 `{ok:true,result}`예요. `result.status`는 `applied`(`conflicts`: 적용 중 다른 곳에서 바뀌어 쓰지 않았거나 확인이 필요한 `area:key` 목록), `unchanged`, `reconfirm`(새 `fingerprint`·`summary`·`changes`), `failed`(`stage`, `rolledBack`, `failed`: 되돌리기 읽기·쓰기 실패 키, `conflicted`: 다른 곳에서 바뀌어 되돌리지 않은 키)예요. 적용 단계 순서는 `effects-off`→`sync`→`local`→`live-start`→`effects-on`이에요.

## 채팅 멀티뷰·팔로잉 폴더 저장 형식

채팅 멀티뷰 local `betterchzzk:chat-multiview:v1`(키 이름은 호환 식별자)은 `{version:2,channels:[{channelId,channelName}],chatWidth,chatHeight,corner,x,y,input,scale}`이고 채널은 최대 4개예요. `chatWidth`(240~1600)·`chatHeight`(180~2160)는 채팅 한 칸의 크기이고 패널 크기는 칸 수·화면에서 계산해요. 이 값은 `scale`을 적용한 뒤 화면에 보이는 CSS px이며 배율을 바꿔도 다시 계산하지 않아요. 표시할 때는 배율에 맞춘 채팅 최소(입력창 끔 240×180·켬 340×320에 배율을 곱한 값)보다 작으면 그 최소로 보여 주고, 크기 손잡이는 이 최소와 저장 범위 중 더 엄격한 경계 안에서만 움직여 놓은 뒤 저장값으로 다시 계산해도 크기가 바뀌지 않아요(2026-10-17). 화면보다 큰 패널은 화면에 맞춘 뒤 칸 안에서 스크롤해요. `corner`는 패널을 붙인 화면 모서리(`bottom-right`·`bottom-left`·`top-right`·`top-left`), `x`·`y`는 그 모서리에서의 거리(0~7680)예요. `input`은 칸의 채팅 입력창 표시(boolean, 기본 false), `scale`은 칸의 채팅 크기 퍼센트(70~150 정수, 기본 100)예요. 같은 날 먼저 쓰던 `version:1`(패널 `width`·`height`, 아래 모서리 `corner`, 선택 `input`·`scale`)은 채널·모서리·입력창·채팅 크기를 옮기고 칸 크기·거리는 기본값으로 읽어요. 칸의 프레임 주소는 `https://chzzk.naver.com/live/{소문자 32자리}/chat`만 사용해요. 확인된 칸 문서에는 확장 소유 `<style id="cheese-spanner-chat-multiview-frame-style">` 하나만 넣어 `aside#aside-chatting` 직속의 네이티브 머리(첫 자식 `div:has(> h2)`)·`_banner_`·주간 랭킹 상자(`features/chatWeeklyRanking.js`와 같은 규칙)·입력 도구 `_tools_` 안 `_donation_`, 입력창을 끈 경우 `_area_`를 숨겨요(2026-10-12 공개 번들 `index-VdvK-ysl.js` 기준). 같은 스타일은 채팅 상자의 부모(`div:has(> aside#aside-chatting)`, 공개 CSS `index-B5SHICxp.css`의 `._container_1gtzb_1{min-width:353px}`)의 최소 너비를 풀고 `html`·`body`의 가로 넘침을 숨겨 353px보다 좁은 칸에 좌우 스크롤이 생기지 않게 해요. 팔로잉 폴더 sync `betterchzzk:following-folders:v1`은 `{version:1,folders:[{id,name,channelIds,collapsed}]}`이며 상한은 폴더 10개·이름 20자·지정 150개예요. 정확한 검증은 각각 `shared/chatMultiview.js`, `shared/followingFolders.js`가 소유해요.

## 팔로잉 사이드바 정렬

치지직 새로고침 버튼은 원래대로 동작해요. 사용자 지정 정렬에 쓸 전체 팔로잉 자료를 받은 지 60초가 지나지 않았으면 보충 행에 재사용해요. 수동·자동 갱신으로 유효시간이 늘어나지 않아요. 갱신 뒤 원본 행의 채널 ID나 방송 중 여부가 보충 자료와 어긋나면 한 번 더 조회해요.

사이드바 종료순은 전체 팔로잉 응답의 `streamer.openLive`와 같은 채널의 v3 `live-detail`을 사용해요. `status:CLOSE`, 요청과 일치하는 `channel.channelId`, 유효한 `closeDate`를 함께 확인해요. 전체 목록의 `followDate`나 영상 게시순의 `videoPublishDate`는 종료 시각으로 쓰지 않아요. 선택과 공개 종료 시각은 프로필 local에, 연속 조회를 판단하는 상태는 브라우저 session에 보관해요.

`내가 많이 본 순`은 local 시청 기록의 `channelId`로 묶어 전체 기간의 시청 시간을 계산해요. 같은 채널의 겹친 구간은 한 번만 세고, 상세 구간이 남지 않은 방송별 누적초도 포함해요. 기록 변경·삭제를 반영하며 채널별 합계를 따로 저장하지 않아요. 기본으로는 두 정렬 모두 폴더와 고정 그룹 안의 오프라인 채널에만 적용하고, 메뉴의 `온라인 채널 포함`(`cheese-spanner:following-sort-include-live`, local boolean, 기본 false)을 켜면 `내가 많이 본 순`에서 방송 중 채널도 같은 폴더·고정 그룹 안에서 정렬해요(오프라인 숨기기 중에도 유지). 동률은 원본 목록 순서를 따라요.

## 팔로잉 라이브 제목 이력 저장 형식

local `betterchzzkFollowingLiveTitleHistory`의 기본 형식은 `{version:1,polledAt,retryAt,tabRetryAt,entries:[{channelId,liveId,channelName,titleHistory:[{title,firstSeenAt,lastSeenAt}],updatedAt}]}`이에요. 방송은 100개, 방송별 제목은 50줄, 제목은 300자까지 보관해요. 기존 방송은 제자리에서 갱신하고, 100개를 넘으면 가장 오래 확인되지 않은 방송부터 밀어내요(같은 시각이면 이미 모으던 방송, 처음 본 방송끼리는 목록 위쪽을 남겨요). 제목은 NFC·공백 정리만 한 원문이고 같은 방송에서 바로 앞 줄과 다를 때만 새 줄을 더해요. 라이브 ID가 바뀌면 그 채널의 이력을 새 방송으로 교체해요. `retryAt`은 워커 경로, `tabRetryAt`은 탭 경로의 로그인 실패 뒤 다시 시도할 시각이며, 읽을 때 지금부터 10분 뒤까지로 줄여요(시계가 앞서 있던 동안 기록된 값 방어). 정확한 정규화·병합은 `shared/followingTitleHistory.js`가 소유하고, 유일한 writer는 서비스 워커의 `shared/followingTitleCollector.js`예요. 1.4.3까지 팔로잉 본문이 쓰던 같은 키의 값은 그대로 읽되, 수집기가 아직 한 번도 쓰지 않은 저장값(`polledAt` 0)에서 지금 원문 제목을 1.4.3 방식으로 정리한 값과 같은 줄은 원문으로 바꿔 가짜 이전 방제를 만들지 않아요.

네 번째 제목부터는 목록에 마지막 제목과 `archive:{slot,revision}`만 두고, 앞선 최대 49줄을 local `cheese-spanner:following-titles:v1:<slot>`에 `{channelId,liveId,revision,titleHistory}`로 보관해요. 제목이 그대로면 수집기는 목록만 읽고 확인 시각을 갱신해요. 제목이 바뀌면 해당 방송의 이전 제목을 읽어 최종 확인 시각까지 반영하고 목록과 한 번에 저장해요. 목록 순서가 달라져도 보관 위치는 유지하며, 방송이 바뀌거나 빠지면 자리를 재사용하거나 `null`로 비워요. 채널 ID·라이브 ID·이력 번호가 모두 맞을 때만 합쳐요. 라이브 화면에서는 그 채널의 이전 제목만 추가로 읽어요. 목록과 맞지 않는 캐시는 해당 위치만 다시 읽어요. 여러 방송의 보관 위치를 함께 읽다가 실패하면 위치별로 한 번씩 다시 읽어요. 이전 제목을 복원하지 못하면 그 방송의 마지막 제목과 확인 시각·보관 위치를 유지하고 다른 방송은 계속 수집해요. 다른 경로로 수집에 성공해도 로그인에 실패한 경로의 10분 대기는 유지해요.

- 조회 경로: 알람 `betterchzzk:following-title-history`(1분)마다 목록을 한 번 읽어요. 열린 일반(비시크릿)·로드 완료·버리지 않은 치지직 탭이 있으면 그 탭 최상위 프레임 isolated world에 패키지 함수를 `chrome.scripting.executeScript`로 실행해 `credentials:"include"`로 읽어요. 스크립트를 넣지 못한 탭은 다음 탭으로 넘어가며(최대 3개), 탭이 없거나 탭에서 목록을 받지 못하면(실행 실패·status 0·5xx·401/403) 같은 알람에서 워커가 `fetchJson`으로 읽어요. 탭이 200을 받았는데 형식만 다르면 워커로 넘기지 않아요. 함수는 `location.origin`이 `https://chzzk.naver.com`일 때만 요청하고 상태 코드와 JSON만 돌려줘요.
- 표시: 팔로잉 본문은 이전 방제가 저장된 채널의 카드만 v3 `live-detail` `content.liveId`로 확인하고, 확인할 때의 카드 제목이 그대로이며 라이브 ID가 저장된 이력의 `liveId`와 같을 때만 현재 카드 제목과 다른 줄을 보여 줘요(펼칠 때도 다시 확인). 카드 제목이나 제목 링크의 주소(`href`)가 바뀌면 다시 확인하고, 버튼을 누를 때도 현재 링크의 채널이 버튼의 채널과 같은지 다시 읽어요. 확인 결과는 2분 동안만 쓰며 경로 이동에도 그동안 유지해요. 같은 방송이면 버튼·열린 패널이 끊기지 않도록 확인한 지 90초가 지나면 미리 다시 확인하고, 2분이 지난 확인값은 다시 확인하는 중이거나 확인이 실패해도 표시·패널 열기에 쓰지 않아요(2026-10-17). 저장된 라이브 ID가 달라져도 다시 확인해요.
- 라이브 화면 표시(2026-10-20): `/live/{channelId}`에서 그 채널의 저장 이력이 있으면, 사이드바·링크·플레이어(`pzp`) 밖의 제목 후보(`h1`~`h3`, `video_information_title` 등) 중 글자가 저장된 제목과 같은 가장 안쪽 요소를 방송 제목으로 쓰고 바로 뒤에 `#cheese-spanner-live-title-history` 버튼을 둬요. 실제 제목 요소의 클래스는 실측하지 않았어요. 찾은 요소의 글자가 바뀌면(방제 변경) 그 제목으로 다시 확인해요. 확인·유효기간 규칙은 팔로잉과 같고, 화면 변경이 없어도 90초 재확인·2분 만료·실패 15초 뒤 재시도 시각에 스스로 다시 맞춰요. 채팅 변경은 받지 않고, 제목 요소를 아직 못 찾은 동안만 300ms로 묶어 다시 찾아요.
- 근거: 응답 필드는 2026-10-12 치지직 공개 번들(`index-VdvK-ysl.js`)의 팔로잉 화면이 같은 경로에서 쓰는 `liveInfo.liveId`·`liveTitle`·`channel.channelId`이고, 비로그인 GET은 HTTP 401 `{"code":401,"message":"권한이 없습니다."}`였어요. **로그인 상태의 실제 응답과 워커 요청에 로그인 세션이 실리는지는 아직 확인하지 않았어요.**

## 두 실행 영역의 교환

이벤트·속성은 공유 화면의 통신 수단이며 공개된 외부 확장 API가 아니에요. 이벤트 대상·현재 경로·형식·현재 요청을 검증해요. 아래 채팅 요청은 대상 노드에서 동기적으로 요청하고 값을 읽는 형태예요.

| 요청·입력                                                                                                        | 결과·출력                                                                                                                                  | 실패 조건                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| window `cheese-spanner:routechange`, detail `{href, source}`                                                     | 공용 감지 후 `cheese-spanner:routechange:detected`                                                                                         | 같은 href는 중복 라우트 변경으로 처리하지 않아요                                                                                                                                                                                                                                                                                                                                                                                                               |
| `data-cheese-spanner-auto-quality-state`의 `{enabled, quality}` + window `cheese-spanner:auto-quality:state`     | MAIN의 활성·선호 화질 상태                                                                                                                 | 잘못된 입력은 검증된 기본값·비활성 경로로 처리해요                                                                                                                                                                                                                                                                                                                                                                                                             |
| `data-cheese-spanner-auto-quality-request`의 `{requestId, quality}` + window `cheese-spanner:auto-quality:apply` | result 속성에 같은 requestId와 status·reason, 필요 시 `waitForEvent`                                                                       | 응답 ID 불일치·handler 없음은 성공이 아니에요. pending·blocked·selected·already와 이벤트 대기를 구분해요                                                                                                                                                                                                                                                                                                                                                       |
| `data-cheese-spanner-ad-video-state`의 `1` 또는 `0` + document `cheese-spanner:ad-video:state`                   | 동적 광고 훅의 활성 상태·진단 속성                                                                                                         | 저장 옵션이 읽히기 전에는 응답을 변경하지 않아요. 재활성화에 새 문서가 필요할 수 있어요                                                                                                                                                                                                                                                                                                                                                                        |
| `data-cheese-spanner-volume-wheel-options` + window `cheese-spanner:volume-wheel-options`                        | `{enabled, step, boost}` 휠 조절 여부·간격·메인 휠 처리 영역                                                                               | `boost`가 참이면 MAIN은 보조 다시보기만 처리해요. isolated는 저장 옵션과 신뢰된 원본 휠 입력을 확인하고 메인 영상의 볼륨을 조절해요. DOM 속성으로 증폭량을 받지 않아요.                                                                                                                                                                                                                                                                                        |
| message container의 `cheese-spanner:chat-timestamp-source-request`                                               | `data-bcmt-source-time`의 유효한 밀리초 시각                                                                                               | 원본 시각이 없거나 범위가 잘못되면 속성을 지워요. ready 이벤트로 로드 순서 차이를 처리해요                                                                                                                                                                                                                                                                                                                                                                     |
| VOD message container의 `cheese-spanner:chat-user-source-request`                                                | `data-bcoc-source-user`의 작성 계정 해시(`[A-Za-z0-9_-]{1,128}`)                                                                           | 값이 없거나 형식이 다르면 속성을 지워요. 현재 계정 해시와 같을 때 `data-bcoc-own` 표식만 붙이고 저장·전송하지 않아요                                                                                                                                                                                                                                                                                                                                           |
| 다시보기 채팅 행의 `cheese-spanner:vod-chat-position-request`                                                    | `data-bcct-vod-position`의 영상 내 작성 위치(밀리초)                                                                                       | [다시보기 채팅 모아보기](#다시보기-채팅-모아보기)에서 현재 목록과 메시지 정체성을 대조한 뒤 사용하고 즉시 지워요.                                                                                                                                                                                                                                                                                                                                              |
| live/VOD message container의 `cheese-spanner:chat-blind-source-request`                                          | `data-bcct-source-message`의 식별값·역할·본문 메타데이터 또는 `null`, `data-bcct-source-original`의 라이브 원문(최대 2,000자)              | key 1~256자·user 해시 1~128자·2020년~현재+12시간의 정수 time·profile.userIdHash 일치·nickname 1~200자를 검증해요. 요청 쪽은 화면 작성자와 행·본문·라우트의 불변을 재확인하고 두 속성을 즉시 지워요. NORMAL·불완전·미지원 상태·직전 방송의 식별값·원문 없음은 DOM 캐시로 대신하지 않아요                                                                                                                                                                        |
| 채팅 행의 `data-bcwa-user` + `cheese-spanner:watch-activity-source`                                              | `data-bcwa-source`에 본인 메시지면 `{id, at, kind, text, amount}`, 다른 작성자 메시지면 `{otherAuthor:true}` 또는 `{otherAuthor:true, id}` | 요청 계정과 메시지 작성 계정이 다르면 본문·시각·종류·금액 필드 없이 표식만 남기고, 작성 계정 해시가 형식에 맞고 time·type이 안전한 정수일 때만 `id`(`작성 계정 해시:time:type`, 본인 활동 ID와 같은 형식이라 작성자·시각·종류를 담아요)를 붙여요. React 데이터가 없거나 본인 메시지의 상태·시각(2020년 이후, 현재+5분 이내)·지원 활동 종류가 맞지 않으면 결과를 남기지 않아요. 요청 계정 형식이 틀리면 기존 결과를 지워요. 읽은 임시 속성은 요청 쪽이 제거해요 |
| 현재 팔로잉 보충 링크의 `cheese-spanner:following-navigate`                                                      | 페이지 라우터가 처리한 경우 이벤트 취소로 응답해요                                                                                         | 오래된 행·지원되지 않는 이동은 처리 성공으로 표시하지 않아요                                                                                                                                                                                                                                                                                                                                                                                                   |

라이브에서 치지직의 블라인드 안내가 표시되면 채팅 루트에 연결된 `gameChatClient.config.streamingChannelId`를 경로와 대조하고 `messageList`의 최근 200건에서 행의 `key`·`user`·`time`과 일치하는 메시지를 찾아요. 같은 화면 작성자와 메시지의 최신 상태·원문을 읽고 응답 전에 행과 목록 항목을 다시 확인해요. 2026-11-15 실제 채팅 팝업에서 임시 제한 뒤 행 React 속성은 `NORMAL`에 머물렀고 현재 목록의 메시지는 `HIDDEN`으로 전환됐어요. 이 경우 최신 항목에서 원문을 복구하며, 일치하는 목록 항목이 없으면 검증된 행 데이터로 판단해요.

채팅 요청의 detail은 `[author, visibleText, keepOriginal]`이며 기존 2항목 요청도 유지해요. 응답의 기존 `key/user/time/status/nickname`에 `roleCode/roleState`, `verifiedMarkType/verifiedMark/verifiedState`, `normalText/normalEmojis`를 추가하고, 라이브 블라인드 원문에 확인된 `{:token:}` 이모티콘이 있으면 같은 검증 규칙의 `originalEmojis`도 함께 전달해요. 판정과 상한은 [채팅 메시지의 역할과 본문](#채팅-메시지의-역할과-본문)을 따라요. NORMAL 본문과 역할은 원문 복구 OFF에서도 읽되 그 요청은 블라인드 원문 캐시를 채우지 않아요. VOD에서는 원문 속성·캐시를 제공하지 않아요. 요청 전후 메시지·역할·본문·이모티콘·현재 행·라우트가 바뀌면 응답을 거절하고 임시 속성은 소비 후 지워요.

라이브 채널 전환 시 목록에 이미 있는 행은 `[author, visibleText, false, true]`로 현재 채널 소유를 확인할 수 있어요. MAIN은 경로와 채팅 클라이언트의 `streamingChannelId`가 일치하고 최근 200건 안에 현재 행의 `key`·`user`·`time`이 있는 경우에만 응답에 `liveChannelId`를 넣어요. isolated는 목적지 채널과 응답, 현재 화면 작성자·본문이 모두 일치하고 이전 방송에서 확인해 둔 메시지와 충돌하지 않을 때만 그 행을 새 방송 모아보기에 수집해요. 이전 방송의 보관 기록과 소유를 확인할 수 없는 채널 전환 시점의 행은 이전 방송 정리 경계를 유지해요.

자동 화질 state는 기존 enabled·quality만 전달해요. 폐기한 lowLatencyEnabled 입력과 liveLowLatencyEnabled 저장값은 제어를 활성화하지 않아요. 독립 저지연 결과와 멀티뷰 메인 딜레이 전달 속성은 더 이상 발행하지 않아요. 기존 화질 요청·응답과 읽기 전용 스트림 정보 계약은 유지해요.

다시보기에서 키보드 스킵이나 멀티뷰의 `공통 구간으로 이동`으로 본영상 위치를 바꾸면 해당 video에서 `cheese-spanner:vod-user-seek` 이벤트를 보내요. 이벤트에는 이동할 시각을 담지 않아요. 자동 화질 MAIN은 현재 본영상에서 온 이벤트만 사용자 탐색으로 기록하고, 이전 댓글 타임코드나 URL 시작 위치로 돌아가려던 보정을 취소해요.

본인 활동 수집기(`features/watchActivity.js`)는 계정을 새로 확인한 뒤에만 수집하고, 은퇴한 ID가 아니며 `at`이 그 채널의 수집 시작 시각(`since`, 로컬 시계) 이상이고 이동 기준 시각보다 늦은 메시지만 받아요. 채널을 옮기거나 같은 채널에서 방송이 바뀌어 세션 ID가 달라지면 이전 메시지가 새 활동으로 섞이지 않도록 다음 정보를 메모리에만 둬요. 저장·전송하지 않고 문서가 끝나면 사라져요. 방송 확인 요청을 보낸 지 90초가 지나면 다음 응답으로 다시 확인할 때까지 새 활동을 연결하지 않아요. 요청 자체가 90초 넘게 걸리면 그 응답도 사용하지 않고 다시 조회해요. 주 영상이 교체되거나 소스가 초기화되면 교체 전 응답을 무시하고 방송을 다시 확인해요. 이 신호에 따른 재조회는 5초에 한 번으로 제한해요. 방송을 확인하지 못한 동안의 새 채팅·후원은 저장하지 않아요.

- 확인된 계정으로 읽은 메시지: 본인 메시지 ID(수집 여부와 관계없이)와 그 최대 `at`, ID가 있는 다른 작성자 메시지 ID를 채널마다 각각 최근 500개까지 기억해요. stop 뒤에도 남고, 다음 채널을 시작할 때 은퇴 ID 집합(최근 2,000개, 넘치면 더 이전 채널의 ID부터 빠져요)으로 옮겨요. 본인 최대 `at`은 이동 기준 시각으로 넘기고, 다른 작성자의 시각은 기준 시각에 쓰지 않아요.
- 이동 순간 로그에 남은 행: 직전에 확인한 계정(없으면 아무 계정과도 일치하지 않는 내부 값)으로 읽어요. 본인 메시지는 ID를 은퇴시키고 기준 시각을 올리며, ID가 있는 다른 작성자 메시지는 ID만 은퇴시켜요. 판독기 미준비·판독 불가 행, ID 없는 다른 작성자 행, 확인된 계정이 없던 이동의 모든 행은 노드로 보류해요. 보류 행에서 처음 읽힌 본인 메시지는 은퇴시키고 수집하지 않아요. React가 보류 행을 사용자의 진짜 새 메시지에 먼저 재사용하면 그 첫 메시지를 잃어요. 혼입보다 손실을 택한 정책이에요.
- 보호 밖: 이동 전에 이 문서의 수집기가 한 번도 읽지 못했거나 상한으로 ID가 빠진 메시지가, 이동 전에 읽은 모든 본인 메시지보다 늦은 서버 시각을 갖고, 이동 순간 판독 불가였거나 로그에 없었으며, 보류 행이 읽히기 전에 새 노드로 다시 그려지면 `since` 검사만 남아요. 그 서버 시각이 `since` 이상이면 새 채널 활동으로 들어갈 수 있어요. 이동 기준 시각은 채널이 달라도 같은 서버 시계가 뒤로 가지 않는다는 가정에 기대며, 이 가정은 실측하지 않았어요.

2026-10-30 비로그인 Chrome 155 공개 라이브 1곳의 실측에서 다른 작성자 행 20개에 MAIN 요청을 보냈고, 20개 모두 정확히 `{otherAuthor:true,id}`이며 예상 ID와 같았어요. 형식이 틀린 요청 계정에는 20개 모두 결과를 지웠고 임시 속성도 남지 않았어요. 로그인 본인 수집, 이동 순간 React 데이터 결측, 새 노드 재그림 순서, 계정 전환, 은퇴 ID 이관은 실브라우저에서 측정하지 않았어요.

### 라이브 자동 배속 방지

`livePlaybackRateLockEnabled`는 isolated의 `features/livePlaybackRate.js`가 루트 `data-cheese-spanner-live-playback-rate`의 `1 | 0`과 window `cheese-spanner:live-playback-rate:state`로 전달해요. MAIN의 `livePlaybackRatePage.js`는 `1`만 활성화로 인정하며 `/live/<채널>`의 메인 영상만 다뤄요. MAIN에 저장소·메시지·네트워크 권한을 연결하지 않아요.

현재 영상과 React 소유 플레이어·`srcObject`·`_corePlayer.player._mediaController`·HLS `media`가 모두 일치해야 제어해요. `hlsLevelLoaded`의 네이티브 갱신 뒤 `config`와 `userConfig`의 `maxLiveSyncPlaybackRate`를 1로 제한해요. 자동 가속임을 네이티브 `isCatchUpRateActive`와 기존 상한값으로 확인한 경우에만 현재 배속을 1로 복원해요. 수동 배속·위치·재생 시작은 제어하지 않아요. OFF·라우트/영상/소스/인스턴스 교체·광고·pagehide에서는 구독을 해제하고 마지막 네이티브 값과 키 존재 여부를 복원하며, 다른 코드가 바꾼 값을 덮어쓰지 않아요.

### 현재 스트림 정보 읽기

isolated는 현재 메인 video의 `data-bcsi-request`에 `{version:1, requestId}`를 쓰고 같은 video에서 `cheese-spanner:stream-info:read` 이벤트를 발생시켜요. requestId는 길이 1–128의 문자열이며 다른 요청 필드를 받지 않아요. MAIN은 document capture 리스너에서 현재 메인·경로·소유권을 확인하고 같은 video의 `data-bcsi-result`에 동기로 응답해요. 잘못된 요청이나 다른 video에는 응답하지 않아요.

결과 필드는 `{version, requestId, route, status, reason, mode, trackId, sourceToken, trackWidth, trackHeight, trackCodec, onLive}`예요. version은 1, route는 pathname, status는 `ready | unavailable`이에요. ready의 reason은 `ok`이고, unavailable의 reason은 `unsupported-route | player-missing | ambiguous-player | track-missing | player-changed`예요. mode는 `low-latency | standard | unknown`이며 저지연은 확인된 `low-latency`·`low-latency-p2p`, 일반은 `main`·`p2p` 종류에만 대응해요.

trackId는 확인된 문자열 또는 null, 크기는 유효한 양수 숫자 또는 null, trackCodec은 선택 트랙의 `dataset.videoCodec`에서 정규화한 대문자 코덱 문자열(1–32자, `[A-Z0-9._-]`) 또는 null, onLive는 확인한 boolean 또는 null이에요. sourceToken은 메인·provider·소스를 구분하는 페이지 내 임시 문자열이며 원격 미디어 URL이나 React 객체를 넘기지 않아요. unavailable에서는 mode가 unknown이고 나머지 트랙·소스·크기·코덱·onLive는 모두 null이에요. 읽는 동안 소유권이나 트랙 코덱이 바뀌면 player-changed로 처리하고, 같은 pane을 공유해도 서로 다른 소유 플레이어가 있으면 모호한 결과예요.

메인 다시보기에서 현재 영상과 플레이어의 소유 관계가 확인되면 `candidateHeights`로 검증된 트랙 높이 목록을 반환해요. 숫자 높이만 중복 없이 내림차순으로 전달해요. 선택적 `qualityFallback`은 다음 조건에서 반환해요. 자동 화질 목표가 480p일 때 트랙 목록의 모든 항목과 수동 트랙의 높이를 확인해요. 선택 가능한 480p가 없고 그 아래 최선의 트랙을 재생 중일 때 그 높이를 반환해요. 스트림 정보는 실제 재생 높이와 일치할 때 480p 미제공 사유를 표시해요. 이 읽기 자체는 화질을 바꾸지 않아요.

isolated는 version·requestId·route·값 형식을 확인한 뒤 두 임시 속성을 지워요. 응답이 없거나 잘못되면 현재 방식은 확인 불가예요. 과거 `data-cheese-spanner-low-latency-result`를 현재 선택의 근거로 사용하지 않아요. 이 조회는 제어 래퍼 설치·선택·재생·seek·배속 변경을 실행하지 않고, 자동 화질 설정이 꺼져도 작동해요. DOM 이벤트에는 확장 저장소·탭·네트워크 같은 특권 명령을 연결하지 않아요.

패널의 기존 v3 live-detail 조회에서는 OPEN 상태, 요청과 같은 `channel.channelId`, 양수 safe integer liveId로 방송 정체성을 확인해요. 메인·소스 전환 뒤 새 응답으로 동일 방송을 확인해야 최근 자료를 합칠 수 있어요. 경로·대상·소스가 바뀐 요청의 응답은 버리고 현재 전환의 조회로 이어가며 별도 반복 메타데이터 조회를 추가하지 않아요.

## 리소스 모니터 측정 범위

`resourceMonitorButtonEnabled`가 켜진 상태에서 상단 버튼의 신뢰된 클릭으로 측정을 시작해요. isolated의 `resourceMonitor/sampler.js`가 표시 중인 탭에서만 `resourceMetrics`를 연결해요. `content.js`의 기능명이 지정된 DOM 변경 콜백·예약된 동기 실행 구간과 앰비언트 그리기를 측정하고 중첩 구간은 한 번만 합산해요. 채팅 수치는 행 판독 횟수라 재판독을 포함해요. 메인 영상은 기존 `streamInfoModel`의 별도 인스턴스로 관측해요. 탭을 숨기면 관찰자·프레임·타이머·미디어 이벤트를 정리하고 이전 구간의 늦은 완료는 제외해요.

`fetchJson`은 내부 `monitorFeature`를 요청 옵션에서 제거해요. 확장 API 수는 현재 탭의 공용 JSON 요청과 통나무 보상 요청 시도 횟수예요. 요청 취소는 실패·응답 시간에서 제외하고, HTTP 429와 내부 시간 초과는 실패에 포함해요. 공용 JSON은 파싱까지, 보상은 응답 도착까지 측정해요. 응답 시간 95백분위는 최근 200건, 그래프는 약 1초 간격 최대 1,800개 표본이에요. 공유 캐시는 채널 영상 페이지·방송 시간 통계의 공용 요청 캐시와 다시보기 상세 캐시를 집계해요.

여러 표본이 그래프의 같은 가로 위치에 겹치면 선택 지표의 최댓값을 그려요. 상세 표시의 시간과 다른 지표, 실행 시간 합계가 가장 큰 기능도 그 표본을 사용해요. 요청 기능명과 건수는 해당 표본 구간에서 시작된 요청 기준이며 상위 두 기능과 나머지 합계만 표시해요. 요청 강조는 기존 화면 갱신 루프에서 시작 건수의 증가를 확인하고 950ms 동안 묶어요. 탭을 다시 표시해도 이전 요청을 새로 강조하지 않아요.

요약의 기능별 막대는 그래프에 선택한 기간의 전체 표본을 사용해요. 기능별 실행 시간이나 요청 건수를 같은 기간 모든 기능의 합계로 나눠 상위 세 기능만 보여 줘요. 초당 평균은 실행 시간 합계를 실제 표본 구간의 길이로 나눠요. 숨기기 직전의 미완성 구간은 복귀 후 첫 표본에 더하지 않아요. 확장 기능·네트워크 탭은 측정 시작 이후의 누적값을 보여 줘요.

현재 문서의 HTTP(S) Resource Timing 항목에서 `transferSize`가 양수이거나 0이면서 `decodedBodySize`가 양수인 경우만 크기 확인 건으로 세요. 다른 출처의 크기 미노출, 하위 프레임·워커·소켓·업로드 등은 집계할 수 없어요. 보조 라이브와 미리보기의 HLS.js `FRAG_LOADED` 본문 크기는 중복 가능성이 있어 따로 표시해요. 보조 번호는 수신 당시의 칸 순서예요. 브라우저의 긴 작업과 입력 대기는 페이지 전체 표본이며 특정 기능의 원인으로 단정하지 않아요. 확장 저장소는 `getBytesInUse(null)`로 local과 sync 합계만 각각 읽어요.

## 확장 내부 명령

Chrome runtime이 제공하는 sender 정보를 사용하고 요청 본문의 자칭 출처를 신뢰하지 않아요. 성공 응답을 받기 전 UI를 저장 완료로 확정하지 않아요. storage API 오류는 콜백 안에서 소비하고 요청자에게 실패로 전달해요.

### 녹화 다운로드와 저장 폴더

네이티브 플레이어가 다른 방송에서 재사용될 때, 새 녹화 소스는 현재 메인 영상의 신뢰된 `loadstart`·`loadeddata`에서 같은 SDK 플레이어·공급자·영상 소스로 확인돼야 해요. 신뢰된 녹화 버튼 조작 뒤, 워커의 `source-proof`는 확장 ID·최상위 프레임·문서 ID와 `sender.url`의 치지직 출처를 확인해요. 현재 방송 경로는 Chrome이 제공한 `sender.tab.url`의 치지직 주소와 대조해요. 이 주소가 누락되거나 경로가 다르면 거절해요. 검증이 끝나면 기존 `scripting` 권한으로 해당 문서의 MAIN에서 패키지 검사 함수만 실행해요. MAIN은 현재 HLS 영상과 공급자를 직접 대조하고 초기 로드 관찰 기록도 함께 확인해요. 응답은 Chrome이 전달하며 페이지 DOM 속성에서 읽지 않아요. 다시보기는 SDK의 `videoId`와 현재 `service/v3/videos/{videoNo}` 응답의 `videoNo`·`videoId`를, 라이브는 SDK의 `liveId`와 현재 `service/v3/channels/{id}/live-detail` 응답의 `OPEN`·`channelId`·`liveId`를 대조해요. 녹화 시작 직전에도 같은 문서·영상·소스를 다시 확인해요. 이 복구 경로는 치지직 출처의 브라우저 Blob URL로 한정하며 SDK 조회가 불가능하거나 이미 다른 방송이 소유한 소스는 거부해요. Chrome의 반환 경계는 페이지의 DOM 값으로 승인하는 것을 막고, MAIN이 읽는 SDK의 실제 객체와 영상은 치지직 페이지가 관리해요.

메인 다시보기의 녹화 버튼을 누른 시점에 입장 자동 화질이 적용 중이면 같은 영상의 준비 상태를 기다릴 수 있어요. isolated가 현재 메인 영상에 `cheese-spanner:vod-entry-quality:read` 이벤트를 보내고 MAIN이 남긴 `data-cheese-spanner-vod-entry-quality` 속성을 읽은 뒤 지워요. 이 값은 준비 시점 판단에만 쓰며 캡처 권한이나 영상 소유 증명이 되지 않아요. 기다리는 동안 소스가 바뀌면 신뢰된 영상과 현재 다시보기의 소유권을 다시 확인한 뒤 녹화를 시작해요.

복구 경로로 처음 승인한 URL은 같은 경로에서 다시 로드돼도 녹화 버튼을 누를 때마다 최신 로드의 SDK 소유권과 방송 상세를 대조해요. 준비 중 소스 교체나 귀속 재검사가 필요하지 않은 보통 로드에는 이 추가 조회를 적용하지 않아요.

메인 다시보기에서 자동 화질 복구를 끄고 MP4를 녹화할 때는 가능한 경우 녹화용 영상 트랙의 크기를 첫 프레임에 맞춰요. 같은 크기의 프레임은 그대로 전달하고, 네이티브 적응 화질로 크기가 바뀌면 재생 시각과 가로세로 비율을 유지해 녹화 프레임에 맞춰요. 오디오는 원래 캡처 트랙을 전달해요. 원본 플레이어의 화질·재생·트랙 제약을 변경하지 않아요. 필요한 브라우저 API를 사용할 수 없으면 원래 캡처 스트림으로 녹화해요.

이전 방송의 플레이어가 다음 방송 주소에 잠시 남은 동안 새 소스를 로드하면 귀속 미확정 상태로 보관해요. 그 URL이 교체된 영상 요소에서 다시 나타나도 최초 로드와 동일하다는 근거가 없으므로 일반 로드로 승격하지 않아요. 검증 요청은 미확정 소스를 처음 관찰한 로드에서만 가능해요.

플레이어의 **녹화 저장 폴더**는 신뢰된 클릭·키 입력에서 확장 설정의 녹화 항목을 열어요. 사용자가 확장 설정에서 선택한 폴더의 권한을 워커가 확인하고 녹화 파일을 열어요. 파일명은 방향 제어 문자와 Windows 예약 장치명을 거부해요. 동일 이름은 쓰기 잠금 아래 번호를 붙여 구분해요.

- 녹화 메시지는 `{type:"cheese-spanner:video-recorder",version:1,op,...}` 형식이에요. 일반 치지직 최상위 문서의 확장 ID·탭 ID·문서 ID·HTTPS 출처를 확인해요. 발신자 거부는 `untrusted-sender`, 버전 불일치는 `unsupported-version`, 미지원 명령은 `unknown-operation`이에요.
- `status` 응답: `{ok:true,folder,downloads}`. folder는 sync `videoRecorderFolder`를 `normalizeDownloadFolder`로 다시 정규화한 값, downloads는 선택 권한 보유 여부예요.
- 탐색기로 선택한 폴더가 있으면 `start` 응답은 `{ok:true,id,destination:"directory",folder,fileName}`이에요. `folder`는 표시용 이름이며 절대 경로·핸들은 콘텐츠에 보내지 않아요. 파일 이름은 한국 시간의 녹화 시작일과 현재 방송 상세에서 확인한 제목·스트리머 이름이며, 같은 이름이 있으면 `(1)`부터 번호를 붙여요. 생성은 워커 안에서 직렬화해요. 이 경로는 attachment 탐색 없이 `ready`·`write`·`finish`로 직접 파일을 쓰고 닫아요. 선택을 읽거나 접근하지 못하면 `directory-unavailable`·`directory-permission`, 쓰기·닫기 실패는 실패 응답으로 끝내요. 아래 URL 응답은 다운로드 방식일 때만 사용해요.
- `folder-settings`는 검증한 치지직 최상위 콘텐츠에서 확장 `options.html#recording-folder` 탭을 열어요. 폴더 선택 자체는 그 옵션 페이지의 사용자 클릭에서 수행해요. `status`는 직접 선택이 있으면 표시용 `directory`와 `directoryGranted`를 추가해요.
- `start {fileName}`: 경로 구분자·제어 문자·`:*?"<>|` 없이 150자 이하 이름에 `.mp4`·`.webm`만 받아요. `{ok:true,id,url,folder,routed}`로 일회용 `recording-download.txt?id=<UUID>` 주소를 돌려줘요. 탭 ID·문서 ID에 묶고 최대 8개 세션만 유지해요. 새 시작 때 30초 넘게 연락 없는 세션을 정리하며 동시 시작도 상한을 다시 검사해요. 폴더는 저장소에서 읽고 선택 권한이 있을 때만 적용해요.
- 콘텐츠가 `download` 속성 없는 링크로 그 주소를 탐색하면 워커의 fetch 처리기가 `Content-Disposition: attachment`와 MP4·WebM `ReadableStream`을 반환해요. 정확한 주소의 GET·`navigate`·`document` 요청 한 번만 허용하며, fetch·iframe·재사용·만료 주소에는 204를 반환해요. 패키지 텍스트 파일은 이 처리기가 동작하지 않을 때의 안내예요. 외부 요청·새 창·iframe은 없어요.
- `ready {id}`는 다운로드 연결을, `write {id,sequence,data}`는 순서대로 전달할 base64 조각을 받아요. 시작 탭·문서가 다르면 `unknown-recording`이에요. 조각은 디코딩 후 최대 64KiB, sequence는 0부터 하나씩 증가하며 잘못된 입력은 `invalid-chunk`예요. 동시에 한 쓰기만 허용(`write-pending`)하고 스트림이 이전 조각을 받을 때까지 기다려요. 준비·쓰기가 10초 안에 진행되지 않으면 세션과 다운로드를 종료해요.
- `pulse {id}`는 녹화 중 10초마다 보내는 생존 확인이며 쓰기 순서에 영향을 주지 않아요. `finish {id,sequence}`는 마지막 조각 뒤 다음 순서가 맞을 때 스트림을 닫아요. `abort {id}`와 다운로드 취소는 즉시 정리하고 대기 중 쓰기도 실패시켜요. 전체 파일을 모으지 않아요. 브라우저가 한 번에 내보낸 16MiB 초과 Blob은 하나만 별도로 허용하고 64KiB씩 읽어요. 그 외 미전달 조각 합계가 16MiB를 넘거나 두 번째 큰 Blob이 쌓이면 추가 녹화를 멈추고 남은 조각과 네이티브 최종 Blob을 마무리해요. 전체 메모리의 절대 16MiB 상한을 뜻하지 않아요.
- `prepare`: url은 `blob:https://chzzk.naver.com/<UUID>`, fileName은 경로 구분자·제어 문자·`:*?"<>|` 없이 150자 이하 이름에 `.mp4`·`.webm`만 받아요. 어긋나면 `invalid-request`예요. 저장 폴더는 요청 본문이 아니라 저장소에서 읽어요. 폴더가 비면 `{ok:true,routed:false,reason:"no-folder"}`, 권한이 없으면 `reason:"no-permission"`, 있으면 그 blob 주소 하나를 최대 60초·8개까지 워커 메모리에 기억하고 `{ok:true,routed:true,folder}`를 돌려줘요.
- `chrome.downloads.onDeterminingFilename`에서 `url` 또는 `finalUrl`이 활성 녹화 주소 또는 기억한 blob 주소와 같은 다운로드에만 `{filename:"<폴더>/<파일 이름>",conflictAction:"uniquify"}`를 한 번 제안해요. 다른 다운로드에는 제안하지 않아 Chrome이 원래대로 처리해요. `prepare`와 blob 다운로드는 이미 열린 구형 콘텐츠와의 호환용이에요.

### 카테고리 제외

요청은 `{type:"cheese-spanner:category-exclusions",version:1,operation}`이며 최상위 필드는 이 세 개만 허용해요. operation은 아래 형식만 받고, 전체 배열 교체·전체 초기화 명령은 없어요.

| 동작      | operation 입력                                                  |
| --------- | --------------------------------------------------------------- |
| 읽기      | `{kind:"get"}`                                                  |
| 추가      | `{kind:"add",category:{categoryType,categoryId,categoryValue}}` |
| 개별 해제 | `{kind:"remove",categoryType,categoryId}`                       |
| 적용 전환 | `{kind:"setApplied",applied:<boolean>}`                         |

유형은 1~32 UTF-16 code unit의 `[A-Z][A-Z0-9_]*` 문자열이고 ID·표시 이름은 각각 1~200 UTF-16 code unit이에요. 제어 문자·공백만 있는 값은 거부하며 ID `.`·`..`도 거부해요. ID와 이름을 임의로 자르거나 ID의 대소문자를 바꾸지 않아요. 저장 상태의 카테고리 항목과 추가 category에는 세 카테고리 필드만 허용해요. 태그 제외는 같은 형식의 `{categoryType:"CHEESE_SPANNER_TAG",categoryId:<정규화 태그>,categoryValue:<표시 태그>}`예요. ID는 앞의 `#` 제거·연속 공백 축약·NFC·소문자 변환을 거친 1~100자 값이고, 카드의 태그도 같은 정규화로 전체 일치만 비교해요. 원본 카드에서는 같은 출처 링크의 `tags` 값, 같이보기·드롭스 링크와 링크 없는 태그 배지를 읽어요. 대회명은 현재 `/watchparty/{번호}` 링크의 글자예요. 예약 유형은 카테고리 이름 검색 응답에서 받지 않아요.

같은 확장 ID, 음이 아닌 안전한 정수 tab.id, frameId 0과 치지직 발신 출처를 요구해요. SPA 이동 전 문서 URL인 sender.url과 Chrome이 제공하는 현재 sender.tab.url을 구분하고, 현재 탭 URL이 정확한 `https://chzzk.naver.com/lives`인지 검사해요. 현재 탭 URL이 없거나 잘못되면 거절해요. 끝 슬래시·query·hash는 허용하고 다른 경로·하위 프레임·다른 출처·자격 증명·명시한 포트는 거부해요. 본문이 주장하는 출처·탭 ID는 허용 근거가 아니에요.

성공은 `{ok:true,state}`, 실패는 `{ok:false,error:"<코드>"}`예요. local 키 `betterchzzkCategoryExclusionsV1`에 같은 state를 보관해요. 필수 필드는 `version:1`·`revision`·`categories`이고 선택 필드 `applied`는 불리언이에요. `applied`가 없는 기존 목록은 켜진 상태로 읽어요. 제외 목록 파일을 병합할 때는 대상 프로필의 적용 여부를 유지해요. revision은 음이 아닌 안전한 정수이고 categories는 중복 없는 최대 100개의 카테고리 배열이에요. 키가 실제로 없을 때만 revision 0·빈 배열을 읽기 기본값으로 사용하며 읽기 자체는 저장하지 않아요.

전체 방송 진입 시 발신 탭 확인·워커 응답·저장소 읽기가 실패하면 `get`을 최대 세 번 다시 요청해요. 그 뒤에도 실패하면 불러오기 오류를 표시하고, 페이지가 표시되거나 탭이 다시 보일 때 한 번 더 읽어요. 손상된 자료는 즉시 별도로 표시해요. 정상 목록을 먼저 받은 뒤 도착한 읽기 실패는 무시하고, 경로를 떠나거나 기능이 꺼지면 대기 중인 재조회를 취소해요.

| 오류 코드              | 거부·실패 조건                                                           |
| ---------------------- | ------------------------------------------------------------------------ |
| `untrusted-sender`     | 발신 확장·탭·프레임·URL을 승인하지 못했어요.                             |
| `unsupported-version`  | 요청 version이 1이 아니에요.                                             |
| `invalid-request`      | 요청·operation·category의 허용 필드나 값 형식이 아니에요.                |
| `storage-unavailable`  | local 읽기·쓰기 API를 사용할 수 없어요.                                  |
| `storage-read-failed`  | 읽기 콜백 오류·예외·잘못된 콜백 결과로 상태를 읽지 못했어요.             |
| `invalid-stored-state` | 존재하는 저장값이 버전·필드·형식·상한·중복 검사를 통과하지 못했어요.     |
| `limit-reached`        | 이미 100개여서 새 유형·ID를 추가할 수 없어요.                            |
| `storage-write-failed` | 저장 콜백 오류·예외가 생겼거나 실제 변경의 revision을 더 올릴 수 없어요. |

워커의 독립 큐가 수신 순서대로 최신 local 값을 읽어 개별 추가·해제와 적용 전환을 처리해요. 같은 적용값 설정·같은 항목 추가·없는 항목 해제는 저장·revision 증가 없는 성공이고 기존 이름·순서를 바꾸지 않아요. 실제 변경은 저장 콜백 성공 뒤 증가한 revision을 응답해요. 손상·읽기·쓰기·상한 오류에서는 기존 값을 보존해요. 콘텐츠는 확인된 최초 옵션 완료 뒤 활성 전체 방송에서 구독해요. 새 구독의 첫 정상 읽기·변경을 현재 기준으로 받은 뒤 같은 구독의 오래된 revision은 무시해요. 실제 키 삭제는 이전 요청 세대를 무효화하고 빈 상태로 반영해요. 손상 변경 알림은 마지막 정상 상태를 보존하면서 이전 읽기·변경·대기를 무효화해 늦은 콜백이 오류 안내를 지우지 못하게 해요. 이전 구독의 성공·실패·finally도 현재 UI를 바꾸지 못해요.

### 시청 기록 저장과 명령

기록은 서비스 워커의 단일 큐에서 변경해요. 확장 출처 IndexedDB `cheese-spanner:watch-history:v1`의 `broadcasts`에는 방송 ID별 한 행을, `meta`에는 저장 시각·건수·최근 변경 ID, 삭제·임시 ID 연결 기준, 월별 후원 자료를 분리해 보관해요. 방송이 오래돼도 같은 ID면 같은 행을 갱신해요. 시청 세션·활동은 해당 행과 필요한 정리 대상만 읽고, 저장과 정리를 한 트랜잭션에서 끝내요. 방송 2,000건, 활동 본문 방송별 500건·전체 3,000건 상한을 적용해요. 기존 기록 이관 때는 크기 때문에 원본 일부를 버리지 않아요.

- 탭은 보통 한 세션의 전체·일별 누적값(완료한 초)과 최근 200구간까지 전송해요. 소수점은 상세 구간으로 계산해요. 워커는 이전에 받은 구간과 겹치거나 맞닿은 부분만 합쳐 세션당 최근 8,192구간까지 유지해요. 정지한 틈은 짧아도 채우지 않아요.
- 주 영상 교체·소스 초기화·뒤로 가기 캐시 복귀 때는 방송을 다시 확인해요. 확인 중인 채팅과 후원은 버리고, 재생 구간은 탭에서 최근 8,192개까지 따로 보관해요. 같은 방송이면 기존 세션에 합치고 새 방송으로 확인되면 새 세션에만 반영해요. 확인 전에 다시 영상이 바뀌거나 탭이 닫히면 미확인 구간은 저장하지 않아요. 처음 영상이 늦게 연결된 것만으로는 방송 확인 전의 임시 활동을 버리지 않아요.
- 최소 저장 시간에 도달하기 전이나 저장 실패 중에 밀려난 미확인 구간은 탭에서 최대 7,992개 보관해요. 첫 시청 저장·복구·마감 때 같은 세션의 `earlierRanges`로 보충해요. 실패한 뒤의 정기 재시도에서는 최근 구간으로 먼저 저장을 확인해요. 활동만 보내는 경우에는 포함하지 않으며 삭제 장벽으로 세션을 새로 시작하면 비워요.
- 일반 기록은 JSON 기준 10 MiB예요. IndexedDB에서는 세션별 최근 200개보다 앞선 상세 구간의 JSON 크기만 전체에서 최대 2 MiB 별도로 인정해요. 백업 병합은 정규화 전에 보관 건수를 확인하고, 미리보기와 승인 때 모두 정규화가 끝난 저장값에 같은 용량 계산을 적용해요. 새 저장 때 별도 공간이 다 차면 세션에 보관 중인 개수와 200 중 큰 쪽만큼 최근 구간을 유지해요. 삭제나 구간 병합으로 공간이 생기면 이후 저장에서 다시 늘릴 수 있어요. 사라진 구간은 누적·일별 값만 남으므로 이 부분은 중복 시청 여부를 판별할 수 없어요.
- 여러 시청 구간이 있는 세션을 포함한 방송은 IndexedDB 행에 `pairedRanges`를 표시하고 세션별 시작·종료 시각을 `Float64Array`에 번갈아 넣어요. 읽을 때 `{startAt,endAt}` 배열로 되돌리며 메시지·백업 형식과 용량 계산은 같은 JSON 기준을 유지해요.
- 이관할 때 `betterChzzkLiveWatchHistory`의 단일 값·배열 형식을 읽어요. `cheese-spanner:watch-history:recent:v1`이 있으면 원본의 `updatedAt`과 `baseUpdatedAt`이 같은 경우에만 최신 방송 행을 합쳐요. 같은 방송의 최근 행이 원본을 대체하기 전에 시청 시간·세션·활동·삭제 기준과 기존 방송 정보·제목 확인 시각·다시보기 번호가 보존되는지 확인해요. 보관 한도에서 오래된 제목과 구간이 밀려날 수 있어요. 원본에 `recentRequired`가 있는데 짝이 없거나 필수 자료가 손상됐으면 이관하지 않아요. 이관 전후의 방송 ID·채널·제목·세션·구간·일별 합계·은퇴 체크포인트·활동·삭제 기준·별칭·제목 이력을 대조해요. 배열과 구형 인덱스는 본문의 ID를 쓰고, 서로 다른 방송 ID나 다른 채널의 방송 링크가 있으면 이관을 멈춰요. 0초인 날짜의 생략과 빈틈 없이 맞닿거나 겹친 구간의 병합은 허용해요. 구형 제목의 접두사와 확인 시각 미상(0)은 그대로 유지해요. 손실이 예상되면 원본을 남기고 조회·쓰기·백업을 보류해요. 기록 화면에만 `MIGRATION_BLOCKED`로 원본 보존을 안내해요.
- 확장 업데이트 때는 워커가 이관을 바로 시도해요. 브라우저 시작이나 설치 때는 위 두 키의 합계가 1 KiB를 넘는 경우에만 같은 큐에서 이관을 시도해요. 중단된 큰 원본이 남았을 때 탭에서 조회하기 전에 복구할 기회를 줘요. 손상으로 이관이 중단되고 로컬 변경을 감지할 수 있으면 같은 워커에서 30초 동안 중복 검사를 보류해요. 두 원본 키 중 하나가 바뀌면 다음 요청부터 다시 검사해요. 일시적인 읽기 실패는 바로 재시도할 수 있어요.
- IndexedDB에 복사한 행 수와 커밋을 확인한 다음 한 번의 `chrome.storage.local.set`으로 원본을 `{database:"cheese-spanner:watch-history:v1",updatedAt}`으로 교체하고 최근 키를 `null`로 비워요. 전환 전에 워커가 종료되면 복사 당시의 원본 지문과 저장된 사본을 다시 대조해 이어가요. 다른 원본이 생겼거나 전환 표시만 남고 저장소가 사라진 경우에는 빈 기록으로 덮어쓰지 않아요. IndexedDB API가 없는 환경에서만 전환 전 local 형식을 유지해요.
- 평소 local에서는 커밋 시각만 바꿔요. 통지가 실패해도 이미 저장한 요청은 다시 적용하지 않아요. 다음 접근 때 표시를 복구해요.
- 1.5.3·1.5.4에서 백업을 복원하면 행 순서와 DB 헤더가 바뀔 수 있어요. 복귀할 때 별도 보류 키와 삭제 기준을 대조하고 삭제 전에 표시되던 임시 주소(`priorProvisional`)를 구분해요. 삭제한 시청분은 보류 키에서도 제거하고 남은 보류분과 용량을 같은 트랜잭션에서 복구해요. 구버전에서 이미 연결한 시청분은 같은 채널·세션·입장 시각과 기존 시청 구간이 정식 기록에 모두 남은 경우에만 보류 사본을 지워요.
- 1.5.2에서 임시 주소를 정식 방송에 연결한 뒤 삭제하면 삭제 시점과 채널을 검증해 늦은 저장을 막아요. 1.5.2가 생략하는 퇴역 세션의 시청 구간은 전환 준비 당시 체크포인트의 다른 값과 순서가 일치할 때만 기존 DB에서 유지해요.
- 1.5.2로 직접 되돌릴 때만 신뢰한 기록 화면에서 백업 메시지의 `prepareRollback`을 요청해요. 워커는 이 프로필의 시청·채팅·후원과 삭제 기준을 같은 local 키에 임시로 쓰고 DB는 유지해요. 삭제된 세션의 주소 외에 보류 중인 시청분은 복사하지 않아요. 세션당 200구간을 넘으면 준비를 거부해요. 사본을 다시 읽어 확인하고, `cancelRollback`이나 현행 워커의 다음 쓰기 전에 사본이 바뀌지 않았는지 대조한 후 작은 표시로 돌려요. 준비 후 바로 같은 확장 ID의 1.5.2로 전환하고, 복귀할 때는 전환 기능을 지원하는 버전을 사용해요.
- 복귀 시 `database`와 1.5.2의 전체 기록 필드가 함께 있는 값만 검사해요. 준비한 경우 원래 DB의 지문도 대조해요. 준비하지 않은 1.5.2는 DB를 읽지 못하므로 그 버전에서는 이전 기록이 안 보이고 삭제 전 요청을 받을 수 있어요. 복귀할 때 기존 DB의 삭제 기준·별칭·세션·활동·후원 계정을 확인하고 검증한 변경만 큐에서 반영해요. 준비하지 않은 초기화로 보이지 않던 DB를 지우거나 합계만으로 추정 병합하지 않아요. 충돌 시 두 원본을 유지해요. DB 커밋 후 표시 교체가 중단되면 입력과 저장 결과의 지문을 확인하고 표시만 다시 써요. 이 전환은 시청·내 채팅 백업 파일 형식을 바꾸지 않아요.

`shared/data.js`의 `watchHistoryStorage`는 IndexedDB를 지원하면 최초 이관 전에도 원본 전체를 탭마다 읽지 않고 워커에 `{type:"cheese-spanner:watch-history-read",version:1,since}`로 조회해요. `since`는 마지막으로 반영한 `updatedAt` 또는 최초 조회의 `0`이에요. 워커는 이후 변경을 합쳐 `{ok:true,history:{partial:true,updatedAt,entries}}`로 응답해요. 각 행은 누적 절대값이고 삭제·보관 상한으로 빠진 ID는 `null`이에요. 발신 문서에 따라 [열람 범위](security.md#보호-대상과-보관-경계)를 결정해요.

신뢰한 기록 화면만 `view:"capabilities", since:0`으로 압축 지원 여부를 한 번 확인해요. `{ok:true,pageRanges:true}`를 받으면 `view:"page"`를 요청해요. 1.5.3·1.5.4 워커가 형식 확인에 `{ok:false}`만 반환하면 원래 `since`로 `view` 없는 기존 조회를 한 번 보내요. IndexedDB API 없이 local을 읽던 화면에서 DB 전환 통지를 받으면 기존 조회를 바로 보내요. 실제 조회 실패·이관 오류·손상된 응답은 다른 형식으로 재시도하지 않아요.

`view:"page"`에서 200개를 초과하는 정수 밀리초 구간이 시간순이고 겹치지 않으면 세션의 `watchedRanges`를 `{deltaMs:[첫 시작 시각, 길이, 직전 끝과의 간격, 길이, …]}`로 보내요. 수신부는 세션당 최대 8,192쌍, 안전한 정수·유효 시각·음수가 아닌 간격·양수 길이를 확인한 뒤 구간 객체로 복원해요. 손상된 쌍은 조회 실패로 처리해요. 이 형식은 메시지 안에서만 쓰며 기존 조회·저장·백업 형식은 유지해요.

워커는 같은 방송 ID를 마지막으로 바뀐 위치에만 남겨요. 이렇게 합친 변경 목록은 최대 16묶음·총 64개 ID이고, 조회 기준이 될 수 있는 실제 저장 시각은 최근 1,024개까지 보관해요. 목록에서 빠진 변경을 필요로 하는 과거 기준은 함께 버려요. 모르는 시각이거나 초기화·후원 갱신·백업 복원으로 변경을 이어갈 수 없으면 최신 전체 값을 보내요. 복귀 조회 중에 워커가 알림을 다시 보내면 범위와 기준이 같고 해당 시각까지 반영한 응답을 공유해요.

선택 삭제 한 번으로 변경된 방송이 64개를 넘으면, 워커는 그 쓰기 직전·직후 시각과 실제 바뀐 ID, 삭제 후 남은 ID만 메모리에 둬요. 두 시각이 일치하는 기록 화면과 워커 내부 순위 계산에서만 이 목록을 사용해요. 삭제 기준 시각 이후의 세션이 남은 방송은 현재 행을 다시 읽어요. 다음 변경·연결 종료·워커 재시작 때 목록을 비우며, 이때 변경을 이어 볼 수 없으면 전체 조회로 복구해요.

기록 화면·채널 달력·다시보기는 변경 알림을 놓쳐도 탭이 다시 보일 때 마지막으로 표시한 시각부터 확인해요. 뒤로 가기에서 같은 문서를 복원할 때 보임 이벤트와 `pageshow`가 연달아 와도 한 번만 확인해요. 기록에 변화가 없으면 기존 방송 행과 이어보기 핀을 유지해요. 복귀 전의 늦은 응답은 화면을 덮어쓰지 않아요.

기록 화면은 삭제 응답을 기다리는 동안 받은 변경을 응답 뒤의 조회에 함께 반영해요. 삭제 전 조회의 늦은 응답은 버려요. 삭제가 성공한 뒤 조회만 실패하면 삭제 대상을 화면에서 임시로 가리고, 다음에는 전체 기록을 읽어요. 삭제 명령을 반복하지 않아요.

기록을 한꺼번에 읽을 때는 지원하는 브라우저에서 방송 여러 개를 처리할 때마다 경과 시간을 확인해 입력을 처리할 기회를 줘요. 준비 중인 행은 화면에 섞지 않아요. 더 최신 조회가 시작되면 이전 계산을 중지하고, 완료한 목록과 달력 및 다음 조회 기준 시각을 함께 교체해요. 그동안 사용자가 선택한 날짜와 남아 있는 방송의 선택을 유지해요.

치지직 최상위 문서는 용도에 따라 조회 범위를 줄일 수 있어요.

- 팔로잉의 ‘내가 많이 본 순’은 `view:"ranking"`을 추가해요. 워커가 같은 채널의 겹치는 시청 구간을 합쳐 `{updatedAt,seconds:[[채널 ID,초],…]}`를 보내요. 방송별 시간 구간은 워커 메모리에서만 재사용하고, 정렬을 요청할 때 바뀐 방송을 반영해요. 워커가 재시작되면 저장된 방송에서 다시 계산해요.
- 채널 달력은 주소의 32자리 16진수 `channelId`를 추가해요. 워커는 채널 색인으로 읽을 행을 좁혀 `view:"calendar"`와 방송 매칭 정보·중복을 제외한 시청 시간·KST 날짜별 합계를 반환해요. 부분 조회에서 해당 채널을 벗어났거나 표시 대상에서 빠진 변경 ID는 `null`이에요. 채널을 옮기면 이전 시각과 행을 버리고, 숨겨진 동안의 변경은 탭을 다시 볼 때 한 번에 조회해요.
- 시청 기록 저장·임시 ID 연결·백업 병합과 달력·다시보기 조회, 순위·팔로잉 정렬에서는 32자리 16진수 채널 ID만 대소문자를 구분하지 않아요. 같은 영상에서 다시 조회가 실패하면 표시하던 방제와 핀을 유지하고, 성공한 조회에서 삭제가 확인되면 지워요. 다시보기 시각·이전 방제와 이어보기 핀은 영상 상세에서 확인한 `channelId`와 `view:"vod"`를 함께 보내 한 번의 조회를 공유해요. 응답은 `view:"vod"`와 방송 매칭 정보·방제 이력·`vodCutoff`(이어보기 기준 시각 `cutoffMs`와 구간 확인 여부 `hasExactRanges` 또는 `null`)를 담아요. 이전 원본 세션과 요약을 섞지 않도록 이관 때 다시 조회해요. 채널 ID가 없던 기존 기록도 함께 받아 영상 번호·방송 시각·이름 등을 대조해요. 상세에 채널 ID가 없으면 콘텐츠용 전체 조회를 사용해요.

채널별 응답에는 개별 세션과 구간을 싣지 않아요. 워커는 직전 채널 응답 하나를 기억하며, 채널·조회 종류·요청한 기준 시각·현재 커밋 시각이 모두 일치할 때만 재사용해요. 기록을 바꾸거나 연결을 닫을 때 비워요.

숨긴 라이브 탭에서는 정기 타이머가 밀려도 같은 채널의 재생 중인 주 영상에서 마지막 표본 뒤 7.5초 이상 지난 `timeupdate`로 시청량을 보완해요. 한 번에 최대 10초만 계산하고 탐색 중인 구간은 제외해요. 진행 이벤트가 저장 요청을 추가로 보내지는 않아요.

뒤로 가기 캐시에 들어갈 때는 세션을 닫지 않고 저장해요. 복귀 시 재생 표본을 다시 잡고 방송을 재조회해요. 문서가 실제로 종료될 때는 앞선 저장 응답이 오지 않았어도 마지막 누적값과 남은 활동을 같은 세션 ID로 보내요. 브라우저가 문서를 강제 종료하거나 워커가 요청을 받지 못하면 저장을 보장할 수 없어요.

세션 종료 시 마지막 시청량을 계산한 뒤 영상 요소와 활동 중복 확인용 ID를 놓아요. 종료 저장에 실패하면 같은 문서에서 아직 저장하지 못한 세션과 활동을 유지하고 5초, 10초, 20초, 40초 뒤에 재시도해요. 계속 실패하면 5분 간격으로 재시도해요. 시청 기록을 다시 켜면 대기 중인 저장을 시도하고 다른 옵션의 변경은 이 대기 시간을 초기화하지 않아요.

확장 자체를 끄거나 교체해 기존 문서의 확장 ID가 사라지면 그 문서에서는 더 이상 저장할 수 없어요. 이때 시청 추적, 활동 수집과 재시도를 해제해요. 기존 저장분은 유지돼요. 확장을 다시 켠 뒤 새 문서에서 추적을 시작해야 해요. ID가 유지되는 일시적인 워커 응답 실패에는 이 처리를 적용하지 않아요.

시청 기록 메시지는 `{type: "cheese-spanner:watch-history-mutation", version: 1, operation}`이에요. 세션·활동에는 recordId, 채널 메타데이터 entry, 식별자·입장/종료 시각·누적 시청량·시간대를 가진 session, 선택적 activities를 보내요. 세션 시각은 밀리초이고 watchedSeconds는 초예요. 성공은 `{ok:true,result}`, 버전·출처·스키마·저장 오류는 `{ok:false,error}`예요. 설정을 정상적으로 읽기 전에는 추적을 시작하지 않으며, 시크릿 탭은 시청·활동 수집과 그에 필요한 계정·방송 조회를 시작하지 않아요. 워커가 시크릿 탭으로 판정한 응답을 받으면 해당 문서의 추적도 종료해요. 시크릿 탭에서 온 세션 갱신·활동 추가·기록 ID 연결은 저장소를 읽거나 쓰지 않고 `{ok:true,result:{status:"ignored",reason:"incognito"}}`로 응답해요(오류로 답하면 콘텐츠가 닫힌 세션을 계속 재시도하기 때문이에요).

지원 operation은 세션 스냅샷 갱신, 활동 추가, 임시→live 기록 ID 연결, 다시보기 번호 저장, 선택 삭제, 전체 삭제, 후원 가져온 내역 초기화예요. 기록 화면은 다시보기 목록과 상세의 채널·영상 번호가 충돌하는 후보를 제외해요. 번호를 저장할 때 조회를 시작한 기록의 `expected:{channelId,liveId}`를 함께 보내요. 이 값이 있으면 워커는 별칭·채널·방송이 바뀌었거나 이미 다른 번호가 있으면 덮어쓰지 않아요. 활동 추가는 검증된 `live:` 기록을 요구하고, 삭제는 대상 ID와 cutoffAt을 함께 보내요. 과거 후원 월 교체는 서비스 워커의 조회 작업 전용이며 일반 발신자의 직접 요청은 거부돼요.

서비스 워커는 쓰기 큐에 넣기 전에 형식·ID·발신자·시크릿 탭 여부를 검사해요. 세션 스냅샷 갱신과 활동 추가의 시각만은 쓰기 큐 안에서 저장소를 읽은 뒤 판정해요. 판정 기준 시각은 현재 시각과 저장된 같은 세션의 `leftAt`에서 5분을 뺀 값 중 늦은 쪽이에요. 이미 저장한 세션은 기기 시계가 되감겨도 같은 시각을 쓸 수 있어요. 처음 들어온 세션은 현재 시각에 허용 오차만 적용해요. 방송 시작일은 초·밀리초 숫자도 같은 시각의 ISO 문자열로 바꿔 저장해요. 날짜를 해석할 수 없거나 허용 범위를 넘으면 기존 시작일을 유지해요.

임시 기록을 정식 방송에 연결할 때는 정식 방송과 임시 기록에 적용된 삭제 시각을 새로 연결할 부분에만 적용해요. 이미 처리한 삭제를 다시 계산해 이후 복원한 데이터를 지우지 않아요. 압축된 삭제 정보만으로 어느 방송이 지워졌는지 구분할 수 없거나 채널·방송 번호·다시보기 번호·같은 ID의 세션 시작 시각·시청량·구간이나 활동 내용이 충돌하면 연결하지 않고 기존 기록을 유지해요. 채널을 확인할 수 없는 새 자료로 기존 별칭의 대상을 바꾸지 않아요. 백업의 별칭으로 연결할 때도 승인 범위 밖의 삭제 전 기록이 함께 살아나면 해당 방송은 건너뛰어요.

정식 방송을 선택 삭제하면 삭제 시각과 함께 채널·삭제된 세션 ID를 보관해요. 삭제 시각이 남은 방송에 한해 세션 ID를 전체 2,000개까지 유지해요. 실제 삭제한 세션의 임시 주소가 비어 있고 별칭 한도에 여유가 있으면 구버전에서도 알아볼 수 있도록 해당 방송에 연결해요. 늦게 도착한 같은 세션과 방송 번호가 확인된 삭제 전 시청은 거부해요. 같은 채널에서 삭제 전에 시작했지만 방송 번호를 모르는 다른 탭의 첫 저장은 `meta.pendingEntries`에 보류해요. 해당 방송이면 삭제 기준을 적용하고 다른 방송이면 보류한 시청분을 그 방송에 합쳐요. 이미 존재하던 별도 기록과 삭제 뒤 시작한 세션은 유지해요. 1.5.3·1.5.4에서 새로 추가한 임시 행도 복귀 시 저장 순번으로 구분해요.

기존 삭제 시각에 채널 정보가 없고 첫 저장 전에 해당 방송으로 연결 요청이 왔다면 요청한 임시 주소만 확인 대상으로 남겨요. 이 요청만으로 별칭을 만들거나 같은 채널의 다른 시청분을 삭제하지 않아요. 보류분은 방송 목록·통계·백업에 포함하지 않아요. 전체 삭제로 함께 지울 수 있도록 신뢰한 기록 화면에만 `hasPendingWatches:true`를 전해요. 파일의 별칭으로 보류분을 연결하거나 덮어쓸 수 없어요. 삭제된 세션의 재생성을 막기 위해 만든 로컬 별칭에는 `deletionOnly:true`를 표시해 백업에서 제외해요. 이미 연결된 별칭은 연결 시각과 삭제 시각이 같아도 유지해요.

저장소의 기록 별칭 `recordAliases[임시 ID]`는 `{targetRecordId, migratedAt}`이고 선택 필드 `sourceBarrierAt`을 가질 수 있어요. 이 값은 그 임시 ID의 삭제 장벽 가운데 이미 처리한 시각이에요. 처음 로컬 별칭이 생길 때(임시→live 연결이나 백업 병합) 이미 있던 그 임시 기록의 로컬 삭제 시각으로 시작해요. 그 삭제는 해당 임시 세션만의 삭제라서 live 기록 전체에 적용하지 않고, 그 세션의 늦은 저장은 임시 ID의 삭제 장벽이 계속 막아요. 그 뒤 연결 요청이 이 값보다 새로운 출처 삭제를 live 기록 전체에 한 번 적용하면 값을 그 삭제 시각으로 올려 같은 장벽을 다시 적용하지 않아요. 값은 로컬 삭제 장벽에서만 정하고 백업 파일 값으로 정하거나 낮추지 않아요. 백업 파일의 `recordAliases[]` 형식(`sourceRecordId`, `targetRecordId`, `migratedAt`)에는 들어가지 않아요. 필드가 없는 예전 별칭은 이전처럼 동작해요. 그래서 이 필드가 생기기 전에 백업 병합으로 만든 별칭에서는 별칭 전에 따로 지운 임시 기록의 삭제가 다음 연결 때 한 번 live 기록 전체에 적용될 수 있어요. 이미 그렇게 지워진 세션은 복구하지 않아요(파일의 migratedAt은 다른 기기 시각일 수 있어 소급 판정하지 않아요).

### 컴프레서·방송 알림·광고 등록과 후원 조회

컴프레서 읽기는 `{type:"cheese-spanner:audio-compressor-state", kind:"get"}`, 쓰기는 `{type:"cheese-spanner:audio-compressor-state", kind:"set", state:{active:true, volume:0.75}}` 형식이에요. state의 active는 boolean, volume은 0 이상 1 이하의 유한 숫자예요. set의 명시 저장 시 소수 둘째 자리로 반올림하며, 유효한 기존 값의 승계·get 스냅샷은 그대로 보존해요. 같은 확장의 최상위 치지직 sender 탭만 허용하고 본문의 tabId로 대상을 바꿀 수 없어요. get은 기존 탭 선택을 우선하며 없으면 마지막 기본 선택의 스냅샷을 그 탭에 저장해요. 페이지 소비자는 옵션 준비·기능 활성화·첫 재생 경로 진입 뒤 get을 시작하며 홈·목록에서는 등록하지 않아요. 진행 중인 첫 조회는 반복 경로 동기화에서 공유해요. set은 발신 탭 선택과 앞으로 등록될 탭의 기본 선택을 함께 저장해요. 결과는 `{ok:true,state:{active,volume}}` 또는 `{ok:false,error}`이고 필요한 저장이 성공한 뒤에만 성공 응답해요. 최초 기본 선택은 남아 있는 마지막 유효 탭 선택이며 아무 선택도 없으면 비활성·볼륨 1이에요. 다른 열린 탭에 변경을 전파하지 않아요.

방송 등록은 `{type:"cheese-spanner:live-start:channels", kind, channel}`을 사용해요. 옵션 페이지는 add·update·remove·개별 선택을, 치지직 최상위 콘텐츠는 set-notify·set-auto-open·remove를 요청할 수 있어요. 채널 ID와 notify/autoOpen boolean을 검증하고 최대 32개를 보관해요. 결과는 `{ok:true,channels}` 또는 `{ok:false,error}`예요.

같은 발신자 검증을 거치는 `start-wait`·`stop-wait`는 `channel.channelId`를 받아 `{ok:true}` 또는 `{ok:false,error}`를 반환해요. 워커가 local의 `betterchzzk:live-start-fast-wait`에 `{channelId,expiresAt,retryAt}` 또는 해제 상태인 `null`을 저장해요. 시각은 밀리초 단위이며, 브라우저 세션의 전용 알람과 함께만 대기를 복원해요. 빠른 대기는 설정 백업 대상에서 제외해요.

광고 등록 동기화 `{type:"cheese-spanner:ad-video:sync"}`는 options.html에서만 요청해요. 등록 조정 후 `{ok:true,enabled}`, 출처·등록 오류는 `{ok:false}`예요.

후원 조회 port 이름은 `cheese-spanner:donation-history-import`이고 history.html만 연결해요. 요청은 `start` 또는 `cancel`이에요. 진행·저장·완료·오류를 구분해 전달하고, 동시에 다른 조회가 있거나 미로그인·계정 변경·불완전 데이터이면 error를 보내요. 저장 진입 전 연결 해제·취소는 조회를 중단하며, 이미 저장 중인 결과까지 취소됐다고 약속하지 않아요. 완료는 저장 결과가 확인된 뒤에만 보내요.

## 시청·내 채팅 파일 백업

파일 표식은 `kind: "cheese-spanner.watch-history-backup"`, `formatVersion: 1`이에요. `extensionVersion`, 밀리초 생성 시각 `createdAt`, `records`, `recordAliases`를 포함해요. 각 방송은 표시 메타데이터와 `watch`(원본 세션·구간·일별/전체 합계·과거 세션 확인 정보), `chat`(일반 채팅 메시지·날짜별 횟수·정리 시점)을 가져요. 상세가 없는 과거 합계는 `sessionDetails: null`로 빈 상세 배열과 구별해요. 후원·설정·삭제 장벽은 파일에 넣지 않아요.

정확한 필드와 검증은 `shared/watchHistoryBackup.js`가 소유해요. 파일은 UTF-8 JSON, 현재 상한은 16 MiB예요. 별도 종류·미지원 버전·알 수 없는 필드·손상·개수/길이 초과·식별 충돌·위험 URL은 거부해요. 지원 구형 저장값의 다시보기 번호·세션 시각·방송 링크는 내보낼 때 현재 표현으로 옮겨요. 파일 입력을 조용히 절삭해서 유효한 자료로 만들지 않아요.

시청량은 단조 시계로 누적하고 입장·퇴장과 시청 구간은 장치 시각으로 기록해요. 기기 시각이 전날로 되돌아가면 실제로 재생이 확인된 가장 이른 구간부터 마지막으로 관측한 시각까지 저장해요. 이때도 삭제 기준은 적용하며 활동 수집 시작 시각은 앞당기지 않아요. 시계를 되돌려 시청량이 해당 시간 폭을 넘으면, 세션의 KST 날짜별 값이 총 시청량을 반올림 오차 안에서 설명하고 날짜마다 86,400초 상한을 지키는지 검사해요. 이 경우에도 관측한 입장·퇴장·구간을 그대로 내보내고 복원해요. 세션당 200개를 초과하는 상세가 담긴 파일은 구간 한도가 200개였던 구버전에서 가져올 수 없어요.

| 위치                          | 형식 1의 필드                                                                                                                                                                       |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 최상위                        | `kind`, `formatVersion`, `extensionVersion`, `createdAt`, `records`, `recordAliases`                                                                                                |
| `records[]`                   | `id`, `channelId`, `liveId`, `channelName`, `title`, `titleHistory`, `liveOpenDate`, `liveUrl`, `thumbnailUrl`, `replayVideoNo`, `firstWatchedAt`, `lastWatchedAt`, `watch`, `chat` |
| `titleHistory[]`              | `title`, `firstSeenAt`, `lastSeenAt`                                                                                                                                                |
| `watch`                       | `watchedSeconds`, `dailySeconds`, `sessions`, `sessionDetails`, `retiredSessionCheckpoints`, `retiredSessionStartedAtBarrier`                                                       |
| `sessionDetails[]`            | `id`, `title`, `enteredAt`, `leftAt`, `watchedSeconds`, `dailySeconds`, `watchedRanges`, `closed`                                                                                   |
| `watchedRanges[]`             | `startAt`, `endAt`                                                                                                                                                                  |
| `retiredSessionCheckpoints[]` | `id`, `title`, `enteredAt`, `leftAt`, `watchedSeconds`, `dailySeconds`, `closed`, `checkpointedAt`                                                                                  |
| `chat`                        | `messages`, `dailyCounts`, `cutoffAt`                                                                                                                                               |
| `messages[]`                  | `id`, `at`, `text`, 선택 필드 `sessionStartedAt`                                                                                                                                    |
| `recordAliases[]`             | `sourceRecordId`, `targetRecordId`, `migratedAt`                                                                                                                                    |

`dailySeconds`는 KST `YYYY-MM-DD`→시청 초, `dailyCounts`는 같은 날짜→일반 채팅 횟수예요. 수치와 시각은 음이 아닌 안전한 정수이고, 실제 세션·메시지·생성 시각은 양의 밀리초 Unix 값이에요. 미측정 메타데이터 시각은 0, 없는 표시값은 빈 문자열, 없는 목록은 빈 배열을 사용해요. `closed`는 boolean이에요. 메시지에는 후원 종류·금액이 없으며 일반 채팅 ID와 시각이 일치해야 해요. 별칭은 파일에 포함된 정식 방송과 같은 채널의 임시 ID를 연결해요. `backupRestore` 같은 대상 저장소의 복원 상태는 이 파일 형식에 들어가지 않아요.

구형 은퇴 체크포인트의 상세 구간은 형식 1에 포함되지 않아요. 병합할 때는 같은 방송의 세션 ID와 입장 시각이 일치하면 로컬에 남아 있는 구간을 보존하고 예상 저장 용량에 포함해요. 이 구간을 백업 파일에서 복원한 범위로 취급하지 않아요.

백업 요청은 `{type:"cheese-spanner:watch-history-backup",version:1,action}`이에요. `export`는 추가 입력 없이 `{status:"exported",backup}`을 반환해요. `preview`는 `backup`을 받아 `{status:"preview",confirmationToken,summary,items}`를 반환해요. `import`는 같은 `backup`과 `confirmationToken`을 받아 `{status:"applied"|"unchanged",summary,items}` 또는 다시 확인할 `{status:"reconfirm",confirmationToken,summary,items}`를 반환해요.

응답 외피는 `{ok:true,result}` 또는 `{ok:false,error:{code,message}}`예요. 오류 코드는 `UNTRUSTED_SENDER`, `INVALID_REQUEST`, `INVALID_FILE`, `UNSUPPORTED_VERSION`, `LIMIT_EXCEEDED`, `STORAGE_READ_FAILED`, `STORAGE_WRITE_FAILED`예요. 읽기·저장 오류와 응답을 확인하지 못한 상태를 UI에서 구별해요.

`summary`에는 `exportedAt`, `periodStartAt`, `periodEndAt`, `records`, `storedChats`, `totalChats`, `added`, `updated`, `unchanged`, `skipped`, `restored`가 있어요. 빈 기간은 null, 복원 개수는 추가·갱신 개수와 겹칠 수 있어요. `items`에는 파일 방송별 `recordId`, `title`, `channelName`, `disposition`, `restoresDeleted`, `reason`을 전달해요. disposition은 `added|updated|unchanged|skipped`, reason은 `null|ambiguous-history|identity-conflict`예요.

조회와 변경은 같은 기록 큐에서 순서를 맞춰요. 파일 선택·미리보기는 쓰지 않아요. 같은 파일 반복 적용은 중복 누적되지 않고, 정확한 병합이 불가능한 기존 방송은 전체를 보존하며 건너뛰어요. 새 삭제·충돌 등 확인 의미가 바뀌거나 토큰이 없으면 재확인해요. 일반 시청 증가만으로 확인을 반복 요구하지 않으며 저장할 때 최신 값을 보존해요.

## 새 기능 안내 메시지

패키지 자료는 설치 버전과 문자열로 정확히 일치해야 해요. 첫 자료는 1.4.1이며 버전별 title·summary·cards를 포함해요. cards는 id·title·summary·instructions·target·settingsTarget을 가지며 목적지는 panels, history, stream으로 한정해요. cards가 비어 있으면 요약만 표시해요.

요청은 type=cheese-spanner:update-guide, protocol=1, action, guideVersion을 사용해요. claim/commit/release에는 문서마다 생성한 clientId를 넣어요. claim은 ok:true, show:false와 예약 성공 시 token을 반환하고 commit/release는 같은 token을 받아요. 다른 탭이 아직 소비하지 않은 예약을 보유하면 `reserved:true`를 반환해요. 대기 탭은 화면에 초점이 있고 안내를 표시할 수 있을 때만 다시 요청해요. 실제 표시 권한은 commit의 ok:true, show:true뿐이에요. 오류는 ok:false, show:false이며 자유 URL·선택자나 다른 탭 ID를 받지 않아요.

예약은 탭·documentId에 결합하고 documentId가 없으면 검증한 탭·frame·URL·clientId에 결합해요. 30초 만료, 옵션 변경, 문서 변경, 워커 재시작으로 낡은 예약을 승인하지 않아요. local 키 betterchzzk:update-guide-state에는 schemaVersion:1, version, status 한 건을 저장하며 status는 pending, seen, suppressed예요. 읽기 오류·손상 상태는 자동 표시를 중단해요.

open-settings의 target은 panels, history, stream, categories뿐이고 확장 options.html의 #update-guide- 목적지로 연결해요. 옵션 페이지에서 보내는 replay는 현재 활성 치지직 최상위 프레임만 대상으로 하며 응답은 ok:boolean이에요. 콘텐츠는 같은 확장의 options.html 문서에서 온 요청만 받아요. 기존 옵션 발신자 검증도 허용한 네 목적지 hash와 정확한 확장 protocol·hostname·pathname을 확인하며 임의 query·다른 hash·하위 프레임은 허용하지 않아요.

### 채널 영상 검색의 원본 페이지 묶음

`#videos-PANEL`에서 선택한 탭과 정렬을 우선하고, 해당 컨트롤이 없을 때는 주소의 `videoType`과 `sortType`을 확인해요. 전체는 `videoType`을 생략하고 지난 방송은 `REPLAY`, 업로드는 `UPLOAD`로 전송해요. `LATEST`와 `POPULAR`의 페이지 순서를 유지하고 채널·유형·정렬별로 인덱스를 구분해요. 같은 채널의 같은 영상은 성공한 댓글 조회를 원래 유효시간 안에서만 재사용해요. 댓글이 닫힌 걸 확인하면 다른 정렬의 사본도 비워요.

2026-10-03 실제 `#videos-PANEL`에서 영상 grid와 형제인 컨테이너 안의 `ol > li > button` 숫자 페이지 묶음을 확인했어요. 클래스는 `_container_1ihlx_1`, `_list_1ihlx_35`, `_button_1ihlx_8` 형태였고 pagination 이름·다음/이전 버튼이 없었어요. 구현은 해시 대신 현재 grid 형제·숫자 목록 구조를 확인해 검색 결과 표시 중에만 원본 묶음을 숨겨요. [실측·복원 검증](https://github.com/neder2/cheese-spanner-internal/blob/main/archive/product-docs/2026-11-11/1.4.8/docs/measurements/vod-search-pagination-2026-10-03.md)을 참고해요.

## 전체 방송 목록 새로고침

`features/liveListRefreshPage.js`는 MAIN에서 `/lives`의 `button#RECOMMEND[role=tab]` 바로 뒤에 새로고침 버튼을 붙여요. 사이트의 QueryClientProvider에서 찾은 `client`로 `["all-lives", routeKey, filters]` 중 활성 쿼리 하나만 정확히 지정해요. 직접 네트워크·확장 권한은 사용하지 않아요.

2026-12-13 Chrome에서 정렬을 바꾸면 치지직이 새 목록을 요청하고, 선택한 정렬을 다시 누르면 요청하지 않는 것을 확인했어요. 시청자순·시청자역순·최신순·추천순을 클릭하면 선택된 탭 ID와 `filters.sortType`이 일치할 때 해당 목록을 갱신해요. 정렬 전환으로 클릭 이후 이미 성공한 응답은 재사용하고, 진행 중인 요청은 `cancelRefetch: false`로 공유해요. 탭을 다시 누르면 현재 목록을 재조회해요. 새로고침 버튼은 최소 1초와 요청 완료까지 비활성화하지만 정렬 탭은 계속 사용할 수 있어요.

성공 시 `cheese-spanner:live-list-refreshed`로 목록 도구의 오래된 메타데이터·집계·추가 카드를 무효화하고 검색·필터 조건은 보존해요. 완료를 알리기 전에 같은 버튼·경로·정렬·활성 목록 쿼리인지 확인해요. 새 요청을 시작하거나 정렬·필터가 바뀌면 버튼 설명을 기본 문구로 돌려요. 요청 중 원래 목록으로 돌아와도 이전 요청의 완료는 무시해요.

2026-11-29 Chrome에서 같은 방송의 썸네일은 목록 재조회 뒤에도 기존 `date`를 유지했고, 현재 시각으로 갱신한 이미지 응답에서 새 내용이 확인됐어요. 재조회에 성공하면 목록을 다시 그릴 시간을 준 뒤 같은 방송 링크와 이미지 주소가 유지된 치지직 라이브 CDN 썸네일의 `date`만 갱신해요. 브라우저가 기존 이미지 요소에서 새 주소를 로드해요.

정렬 전환 직후에는 응답이 끝나도 카드가 아직 없거나 새 카드가 이전 `date`를 쓸 수 있어요. 활성 쿼리의 `state.data.pages[].data[]`에서 `channel.channelId`와 `liveImageUrl`을 읽어 현재 카드의 링크와 CDN 이미지 경로를 대조해요. `{type}`에는 현재 이미지의 크기 숫자를 대입해 비교해요. 일치하는 카드의 `date`가 더 오래된 경우에만 해당 값을 갱신해요. 늦게 붙거나 교체되는 카드에도 적용할 수 있도록 방송 링크당 하나씩, 총 2,000개까지 메모리에 보관하고 같은 문서에서 `/videos`를 거쳐 `/lives`로 돌아오면 다시 대조해요. 다른 경로로 이동하거나 `pagehide`가 발생하면 비워요. 목록 도구의 보충 카드에는 마지막 새로고침 성공 시각을 사용해요. 확인된 라이브 CDN 경로에서 `date`가 없거나 더 오래된 경우에만 넣어요.

시청자역순·최신순에서 검색·필터 조건 줄이 보이면 현재 정렬에 연결된 활성 쿼리와 관찰자가 각각 하나인지 확인해요. 그 목록의 `hasNextPage`가 참일 때만 **다음 방송 더 보기**를 제공해요. 클릭 시 같은 쿼리인지 다시 대조하고 조회 중이면 중복 요청하지 않아요. 원본의 `fetchNextPage({ cancelRefetch: false })`를 사용하며 시청자순 자료는 섞지 않아요.
