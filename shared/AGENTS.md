# 공용 기반 작업 지침

## 책임과 실행 컨텍스트

- 워커 의존성은 `window`·`document` 없이 동작해야 해요. 기존 `CheeseSpanner.utils`에 병합하고 저장소 콜백에서 즉시 `runtime.lastError`를 읽어요. 읽기에 실패하면 덮어쓰지 않아요.
- `selectors.js`는 isolated 전용이에요. 선택자 체인은 쉼표로 합치면 문서 순서가 우선하므로 분리해요. URL 허용 전 호스트·용도·소비 지점을 확인해요.
- Chromium의 중복 제거 때문에 `volumeControls.js`와 `volumeControlsPage.js`는 world별 경로와 동일 구현을 유지해요.
- `vodTimeline.js`·`vodLiveResumeModel.js`는 계산만 맡고 조회는 호출자가 주입해요. KST 날짜·17시간 분할 모델·실제 미디어 범위를 구별해요. `vodDetailStore.js`의 [공유 조회](../docs/engineering-notes.md#조회-취소캐시)는 마지막 소비자 취소 때만 중단해요. 늦은 응답은 새 캐시에서 제외하고 `AbortError`만으로 취소를 단정하지 않아요.
- `liveTiming.js`는 멀티뷰·스트림 정보의 라이브 끝과 연속 버퍼만 계산해요. 경계 전진 전·소스 교체·역행·오래된 시계는 측정 대기예요. 결측과 0을 구별해요.

## 설정 저장 경계

- `settings.js` 스키마에서 키·기본값을 파생해요. UI·권한 요청은 분리해요. 옛 `chatToolsEnabled` 선택은 보존하되 폐기·미공개 키로 새 기능을 켜지 않아요.
- [설정 저장 큐](../docs/contracts.md#설정-저장-큐)는 발신자·키·값·기대값을 검증해요. 백업 대상은 옵션 페이지·워커가 `withOptionsStorageLock` 안에서 최신 값을 읽고 써요. 콘텐츠는 `settingsStoreSet`으로 요청해요. 네트워크 조회는 잠금 밖에서 해요.
- [설정 파일](../docs/contracts.md#설정-파일) 검증·계획은 `settingsBackup.js`, 적용은 `settingsStore.js`가 맡아요. 한 번 잠가 지문 대조·단계별 쓰기·실패 복구를 끝내요. 효과 끄기는 처음, 켜기는 마지막이에요. 외부에서 바뀐 키는 이후 쓰기·복구에서 빼고 알려요.

## 카테고리 제외 저장

- [카테고리 제외](../docs/contracts.md#카테고리-제외)는 유형·ID의 대소문자를 보존해요. 예약 유형 `CHEESE_SPANNER_TAG`의 ID만 태그 규칙대로 정규화해요. 필드·버전·길이·중복·100개 상한을 검사하고 손상된 값은 자르거나 초기화하지 않아요.
- `categoryExclusions.js`는 DOM 없이 워커·isolated에서 써요. [개별 저장 요청](../docs/security.md#카테고리-제외의-저장-권한)은 같은 확장의 현재 `/lives` 최상위 콘텐츠만 허용해요. MAIN·DOM 속성·합성 이벤트는 거부해요. 콘텐츠에서 세대·revision으로 삭제 전 응답을 걸러요.
- 전용 큐에서 최신 local 값만 수정해요. 중복 추가·없는 항목 해제는 변경 없이 성공해요. 저장 후에만 새 revision을 반환하고 실패해도 선택과 다음 요청을 보존해요. 설정 잠금과 함께 쓰는 경우는 제외 목록 가져오기뿐이에요.

## 기록·백업·후원

- [시청 기록](../docs/contracts.md#시청-기록-저장과-명령)의 이관·저장은 background 기록 큐만 맡아요. 검증·병합과 방송별 IndexedDB 처리를 분리하고 읽기·쓰기 모두 기록·활동·제목·구간의 길이와 개수를 제한해요.
- 세션은 절대값 스냅샷이에요. 재전송·여러 탭·늦은 요청에도 중복 누적하지 않아요. 방송별 합계와 동시 시청을 합친 전체 합계를 구별해요. 초기화·임시 ID 연결·보관 상한이 겹쳐도 삭제 기록을 복원하지 않아요.
- [백업·복원](../docs/security.md#백업-입력과-복원-권한)은 기록 페이지 문서·토큰 검증 후 같은 큐를 써요. 병합은 순수 계산이에요. 원본 시청·내 채팅만 내보내고 후원은 보존해요. [재적용과 구형 합계](../docs/engineering-notes.md#백업의-원본삭제-범위)를 구별하고 복원은 파일 속 항목에만 허용해요. 삭제·퇴역 장벽을 지키고 `chatCutoffAt`·`backupRestore`의 정리·삭제·늦은 ID 연결을 검증해요.
- 본인 일반 후원은 사용자 요청으로 조회하고 워커가 계정을 재확인한 뒤 기록 큐로 저장해요. 시청 세션을 만들거나 금액·내용만으로 합치지 않아요. 빈 달도 완료로 보관하되 계정·페이지 변경, 취소, 한도 초과 시 일부 자료나 완료 상태를 쓰지 않아요.

## 워커의 독립 작업

- [알림·자동 입장](../docs/business-rules.md#방송-알림자동-입장)은 최초 관측·재시작 때 기준만 잡아요. 새 방송은 독립 큐에서 상태 저장 후 실행하고 같은 방송에 재시도하지 않아요. `url`·`pendingUrl`의 방송·대기 탭 중복을 막아요. 5초 대기는 한 채널·최대 1시간·첫 감지까지이며 `429 Retry-After`를 지켜요.
- 동적 광고 등록은 최종 저장값에 맞춰 소유한 등록만 바꿔요. 불필요한 CSS·제외 경로·프레임 주입을 검사하고 플레이어 처리는 분리해요.
- [녹화](../docs/contracts.md#녹화-다운로드와-저장-폴더)는 시작 탭·문서와 조각 순서를 확인하고 전체 파일을 모으지 않아요. 선택 폴더는 확장 IndexedDB 핸들·권한·파일명을 검증해 직접 써요. 미선택 시에만 일회용 다운로드를 쓰고 `downloads` 권한이 있어야 해당 녹화에 재검증한 하위 폴더를 적용해요.
- 팔로잉 폴더·방제 이력·채팅 멀티뷰 모델은 DOM·Chrome API 없이 공유해요. 폴더 복구는 활성 탭 최상위에서 초기화·공용 모듈을 따로 검사하고 구독을 유지해요. [방제 이력](../docs/contracts.md#팔로잉-라이브-제목-이력-저장-형식)은 일반 탭 우선 조회·워커 단일 쓰기를 지켜요.
- [라이브 멀티뷰 수동 목록](liveMultiviewPreset.js)은 워커에서 한 개만 직렬 저장해요.

## 치지직 안 공통 테마

- [디자인 기준](../docs/tracking/decisions/0006-ui-theme.md)에 따라 [uiTheme.js](uiTheme.js)에만 토큰·대체값을 둬요. 값·표식 변경 시 내부 저장소에 날짜와 실측값을 남기고 이 표만 고쳐요. 루트 표식 부재·충돌은 다크예요. 부분 문자열·OS 설정으로 추정하지 않아요.
- isolated의 `content.js` 직후, `updateGuideView.js`·기능보다 먼저 로드해요. MAIN·워커는 제외해요. 확장 페이지는 `styles.css`·`extensionPageTheme.js`로 저장 테마를 즉시 적용·구독하고 옵션에서만 미리 봐요.
- `ensureUiTheme()` 최초 요청에 문서당 한 번 변수와 패키지 Pretendard만 넣고 OFF에도 유지해요. 글꼴은 치지직에만 공개해요. 원격 URL·`@import`·중복 선언 없이 다른 문서도 공용 함수로 지원해요.
- 18px 미만은 대비 4.5:1을 지켜요. `--bct-text-dim`·`--bct-brand-text-base`는 큰 글자·비활성·비문자 표시에만 써요. 라이트에서 작은 `--bct-brand-text`·`--bct-danger`는 `--bct-bg`·`--bct-surface` 위에서만 써요. [댓글 정렬·시각·사진](../features/vodComments/view.js)의 원본 재현용 토큰을 유지해요. 이미지·합성은 `@container style(--bct-scheme:light)`, 레이어는 해당 쌓임 맥락의 `--bct-z-*`를 써요.

## 새 기능 안내 공용부

- 설치 버전과 일치하는 로컬 자료만 써요. 자동·수동 모두 비모달 한 창에 전체 항목과 닫기 버튼만 둬요. 페이지 넘김·설정 이동·위치 강조는 제외해요. 워커에 DOM 뷰를 넣지 않아요.
- 워커의 독립 큐에서 문서·토큰 검증과 소비 저장 후 자동 표시를 승인해요. 읽기 실패·손상·이전 문서·만료 토큰은 거부해요. OFF/ON 경합·워커 재시작 뒤 소급 표시를 막아요. 광고·방송 등록도 `isOptionsPageSender`로 주소·hash를 검증해요.

## 회귀 검증

[검증 기준](../docs/standards.md#검증-기준)에 따라 관련 `tests/*.test.js`를 골라요.

- 설정은 `settings`·`options-page`·`options-save-race`·`settings-store`로 발신자·기대값·쓰기 순서·무잠금 대조군·복구 실패와 충돌을 확인해요. 파일 적용과 복원 직후 기준화는 `options-settings-backup`·`live-start`도 확인해요.
- 제외는 `category-exclusions-store`·`category-tools-*`로 다중 탭·손상·콜백 실패·독립 큐를, `extension-pages`·`refactoring-data-modules`로 로드 순서를 확인해요. Chrome 재시작·SPA 발신 정보는 별도 실측해요.
- 기록은 `watch-history-*`·`watch-activity`·`donation-history-import`에서 삭제 경합·활동 단독 저장·계정·이관 중단·트랜잭션 실패·워커 재시작·부분 조회를 확인해요. 분할 방송은 `vod-timeline`과 통계·시계 소비자도 검사해요.
- 공용 저장소·라우트·선택자는 `extension-pages`, URL·구간은 `security-boundaries`·`navigation-data`, 알림·등록은 `live-start*`·`ad-video-registration`, 테마는 `ui-theme`·`extension-pages`, world·단일 writer·패키지 실행은 `release-safety`를 확인해요. 로드 순서 변경은 전체 검증해요.
