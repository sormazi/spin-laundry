/**
 * Home screen: pick a building and room (remembered in localStorage), see a
 * live summary for the selected room at the top, and open the room view.
 * The summary polls the same 20s room-status endpoint while visible.
 */
import { useEffect, useState } from 'react';
import type { BuildingSummary, RoomSummary } from '@spin/shared';
import { fetchBuildings } from '../api';
import { SummaryCard, type SummaryRoomInfo } from '../components/SummaryCard';
import { TopBar } from '../components/TopBar';
import { useNow } from '../hooks/useNow';
import { useRoomStatus } from '../hooks/useRoomStatus';
import { loadLastRoom, saveLastRoom } from '../storage';

interface HomePageProps {
  intervalSec: number;
}

export function HomePage({ intervalSec }: HomePageProps) {
  const [buildings, setBuildings] = useState<BuildingSummary[] | null>(null);
  const [loadingBuildings, setLoadingBuildings] = useState(true);
  const [buildingsError, setBuildingsError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [selectedBuildingId, setSelectedBuildingId] = useState<string | null>(null);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoadingBuildings(true);
    setBuildingsError(null);
    fetchBuildings()
      .then((response) => {
        if (cancelled) return;
        setBuildings(response.buildings);
        const last = loadLastRoom();
        const savedBuilding = last
          ? response.buildings.find(
              (building) =>
                building.id === last.buildingId &&
                building.rooms.some((room) => room.id === last.roomId),
            )
          : undefined;
        const initialBuilding = savedBuilding ?? response.buildings[0];
        const initialRoom = savedBuilding
          ? savedBuilding.rooms.find((room) => room.id === last?.roomId)
          : initialBuilding?.rooms[0];
        if (initialBuilding && initialRoom) {
          setSelectedBuildingId(initialBuilding.id);
          setSelectedRoomId(initialRoom.id);
          saveLastRoom({ buildingId: initialBuilding.id, roomId: initialRoom.id });
        } else {
          setSelectedBuildingId(initialBuilding?.id ?? null);
          setSelectedRoomId(null);
        }
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setBuildingsError(
          caught instanceof Error ? caught.message : 'Could not load the residence halls.',
        );
      })
      .finally(() => {
        if (!cancelled) setLoadingBuildings(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  const selectedBuilding =
    buildings?.find((building) => building.id === selectedBuildingId) ?? null;
  const selectedRoom =
    selectedBuilding?.rooms.find((room) => room.id === selectedRoomId) ?? null;

  const { data, error, loading, refresh } = useRoomStatus(selectedRoomId, intervalSec);
  const nowMs = useNow(10_000);

  // Ignore a payload that belongs to the previously selected room.
  const roomStatus = data && selectedRoom && data.room.id === selectedRoom.id ? data : null;
  const summaryError = selectedRoomId ? error : null;
  const summaryLoading =
    loading || (selectedRoomId !== null && roomStatus === null && summaryError === null);

  const selectBuilding = (buildingId: string): void => {
    const building = buildings?.find((item) => item.id === buildingId);
    if (!building) return;
    setSelectedBuildingId(buildingId);
    const keepRoom = building.rooms.find((room) => room.id === selectedRoomId);
    const nextRoom = keepRoom ?? building.rooms[0] ?? null;
    setSelectedRoomId(nextRoom?.id ?? null);
    if (nextRoom) saveLastRoom({ buildingId, roomId: nextRoom.id });
  };

  const selectRoom = (room: RoomSummary): void => {
    if (!selectedBuildingId) return;
    setSelectedRoomId(room.id);
    saveLastRoom({ buildingId: selectedBuildingId, roomId: room.id });
  };

  const summaryRoom: SummaryRoomInfo | null =
    selectedBuilding && selectedRoom
      ? {
          id: selectedRoom.id,
          buildingName: selectedBuilding.name,
          roomName: selectedRoom.name,
          floor: selectedRoom.floor,
        }
      : null;

  return (
    <div className="app-shell">
      <TopBar
        right={
          <a className="top-link" href="#/about">
            About &amp; privacy
          </a>
        }
      />
      <main className="page home-page">
        <section className="hero">
          <p className="eyebrow">NYU residence halls</p>
          <h1>
            Know before
            <br />
            you haul.
          </h1>
          <p className="lede">
            Live washer and dryer availability for your laundry rooms — so you don’t carry a
            basket to a room that’s all busy.
          </p>
        </section>

        {loadingBuildings && !buildings && (
          <section className="summary-card" aria-label="Loading rooms">
            <span className="skeleton skeleton-title" />
            <span className="skeleton skeleton-line" />
            <span className="skeleton skeleton-tiles" />
            <span className="skeleton skeleton-button" />
          </section>
        )}

        {buildingsError && !buildings && (
          <section className="error-state" role="alert">
            <div className="error-icon" aria-hidden="true">
              !
            </div>
            <h2>We couldn’t load the residence halls</h2>
            <p>{buildingsError}</p>
            <button
              type="button"
              className="primary-btn"
              onClick={() => setReloadToken((token) => token + 1)}
            >
              Try again
            </button>
          </section>
        )}

        {buildings && buildings.length === 0 && (
          <section className="empty-state">
            <h2>No laundry rooms yet</h2>
            <p>The server hasn’t been seeded with any buildings. Run `npm run seed:reset`.</p>
          </section>
        )}

        {buildings && buildings.length > 0 && (
          <>
            {summaryRoom && (
              <SummaryCard
                room={summaryRoom}
                status={roomStatus}
                loading={summaryLoading}
                error={summaryError}
                nowMs={nowMs}
                onRetry={refresh}
              />
            )}

            <section className="picker" aria-labelledby="pick-building-heading">
              <div className="picker-head">
                <h2 id="pick-building-heading">Pick your building</h2>
                <span className="picker-hint">Remembered on this device</span>
              </div>
              <div className="building-tabs" role="tablist" aria-label="Residence halls">
                {buildings.map((building) => {
                  const selected = building.id === selectedBuildingId;
                  return (
                    <button
                      key={building.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      className={`building-tab${selected ? ' is-selected' : ''}`}
                      onClick={() => selectBuilding(building.id)}
                    >
                      {building.name}
                    </button>
                  );
                })}
              </div>

              {selectedBuilding && (
                <>
                  <h2 className="rooms-heading">
                    {selectedBuilding.name} laundry rooms
                  </h2>
                  <div className="room-list">
                    {selectedBuilding.rooms.map((room) => {
                      const selected = room.id === selectedRoomId;
                      return (
                        <button
                          key={room.id}
                          type="button"
                          className={`room-option${selected ? ' is-selected' : ''}`}
                          onClick={() => selectRoom(room)}
                          aria-pressed={selected}
                        >
                          <span className="room-option-main">
                            <span className="room-option-name">{room.name}</span>
                            <span className="room-option-meta">
                              Floor {room.floor} · {room.washerCount} washers · {room.dryerCount}{' '}
                              dryers
                            </span>
                          </span>
                          <span className="room-option-mark" aria-hidden="true">
                            {selected ? '✓' : '→'}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
            </section>
          </>
        )}

        <p className="page-footnote">
          Spin shows availability and student reports only. Laundry payments happen in the
          vendor’s app — Spin never handles payments. <a href="#/about">About &amp; privacy</a>
        </p>
      </main>
    </div>
  );
}
