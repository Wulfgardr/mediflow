import { useEffect, type Dispatch, type SetStateAction } from 'react';

export function useExpiry<T>(value: T | null, setValue: Dispatch<SetStateAction<T | null>>, milliseconds: number, onShow?: () => void) {
    useEffect(() => {
        if (value === null) return;
        onShow?.();
        const timer = setTimeout(() => setValue(current => current === value ? null : current), milliseconds);
        return () => clearTimeout(timer);
    }, [value, setValue, milliseconds, onShow]);
}
